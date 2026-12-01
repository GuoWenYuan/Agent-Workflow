import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { validateConnection, callProvider } from '../server/providers.js';
import { git, prepareWorkspace, snapshot, submitApproved } from '../server/git.js';

async function fixture(t) { const dir = await mkdtemp(join(tmpdir(),'workflow-test-')); t.after(()=>rm(dir,{recursive:true,force:true})); const store=await new Store(dir).init(); return {dir,store,engine:new Engine(store)}; }
async function until(fn) { for(let i=0;i<100;i++){if(fn())return;await new Promise(r=>setTimeout(r,50));}throw new Error('Timed out'); }

test('secrets stay outside public state and survive restart',async t=>{
  const {store,dir}=await fixture(t);store.secrets.connection='private-test-credential';store.state.connections.push({id:'connection',name:'test',type:'api'});store.state.settings.note='private-test-credential';await store.save();
  assert.equal(store.publicState().settings.note,'[密钥已隐藏]');assert.equal(store.publicState().connections.at(-1).hasKey,true);assert(!JSON.stringify(store.publicState()).includes('private-test-credential'));
  const restored=await new Store(dir).init();assert.equal(restored.secrets.connection,'private-test-credential');
});
test('provider validation prevents remote plaintext key transmission and shell wrappers',()=>{
  assert.throws(()=>validateConnection({name:'x',type:'api',baseUrl:'http://example.com/v1',model:'m'}),/HTTPS/);
  assert.throws(()=>validateConnection({name:'x',type:'harness',command:'unsafe.cmd',args:[]}),/shell/);
  assert.equal(validateConnection({name:'x',type:'api',baseUrl:'http://localhost:9000/v1',model:'m'}).type,'api');
});
test('demo workflow cannot run before approval; review and final acceptance are separate gates',async t=>{
  const {store,engine}=await fixture(t);
  const p=engine.createProject({name:'背包模块',directory:'.',goal:'支持堆叠',employeeIds:store.state.employees.map(e=>e.id)});engine.buildPlan(p);
  assert.equal(p.status,'awaiting_start');assert(p.tasks.every(t=>t.status==='pending'));assert.equal(engine.active.size,0);
  await engine.decide(p.id,p.approvals[0].id,'approve');
  for(let stage=0;stage<2;stage++){await until(()=>p.approvals.at(-1).kind==='stage'&&p.approvals.at(-1).status==='pending');await until(()=>engine.active.size===0);await engine.decide(p.id,p.approvals.at(-1).id,'approve');}
  await until(()=>p.status==='awaiting_review');await until(()=>engine.active.size===0);
  assert.equal(p.tasks[3].status,'review');assert.equal(p.tasks[4].status,'pending');
  await engine.decide(p.id,p.approvals.at(-1).id,'approve');await until(()=>p.status==='awaiting_acceptance');await until(()=>engine.active.size===0);
  assert.notEqual(p.status,'completed');await engine.decide(p.id,p.approvals.at(-1).id,'approve');assert.equal(p.status,'completed');
  assert(p.artifacts.every(a=>a.text.includes('本地演示')));
});
test('rework invalidates approvals and resets downstream tasks',async t=>{
  const {store,engine}=await fixture(t);const p=engine.createProject({name:'test',goal:'g',directory:'.',employeeIds:store.state.employees.map(e=>e.id)});engine.buildPlan(p);
  p.tasks.forEach(t=>t.status='done');await engine.rework(p,p.tasks[2].id,'修正边界');assert.equal(p.tasks[0].status,'done');assert(p.tasks.slice(2).every(t=>t.status==='pending'));assert.equal(p.approvals[0].status,'superseded');
});
test('restart does not silently replay active work',async t=>{
  const {store,engine,dir}=await fixture(t);const p=engine.createProject({name:'test',goal:'g',directory:'.',employeeIds:store.state.employees.map(e=>e.id)});engine.buildPlan(p);p.status='running';p.tasks[0].status='running';await store.save();const restored=await new Store(dir).init();assert.equal(restored.state.projects[0].status,'paused');assert.equal(restored.state.projects[0].tasks[0].status,'blocked');
});
test('API mode reports text without claiming tool execution',async()=>{
  const value=await callProvider({type:'demo'},null,'hello',{demoDelay:1});assert(value.includes('没有修改项目代码'));
});
test('Git submission refuses changed reviewed content, then commits only exact approved snapshot',async t=>{
  const {dir}=await fixture(t);const source=join(dir,'repo');await mkdir(source);await git(source,['init','-b','main']);await git(source,['config','user.name','Test']);await git(source,['config','user.email','test@example.invalid']);await writeFile(join(source,'feature.txt'),'base');await git(source,['add','.']);await git(source,['commit','-m','initial']);
  const p={id:'test-project',name:'feature',directory:source};p.git=await prepareWorkspace(p,dir);await writeFile(join(p.git.workspace,'feature.txt'),'reviewed');const approved=await snapshot(p);
  await writeFile(join(p.git.workspace,'feature.txt'),'changed');await assert.rejects(()=>submitApproved(p,approved),/旧审批/);assert.equal((await git(source,['rev-parse','HEAD'])).trim(),p.git.base);
  await writeFile(join(p.git.workspace,'feature.txt'),'reviewed');const result=await submitApproved(p,approved);assert.equal((await git(source,['rev-parse','HEAD'])).trim(),result.commit);assert.equal((await git(source,['status','--porcelain'])).trim(),'');
  await git(source,['worktree','remove',p.git.workspace]);
});
test('Git snapshot refuses sensitive local files before they can be staged',async t=>{
  const {dir}=await fixture(t);const source=join(dir,'secret-repo');await mkdir(source);await git(source,['init','-b','main']);await git(source,['config','user.name','Test']);await git(source,['config','user.email','test@example.invalid']);await writeFile(join(source,'file.txt'),'base');await git(source,['add','.']);await git(source,['commit','-m','initial']);
  const p={id:'secret-test',name:'test',directory:source};p.git=await prepareWorkspace(p,dir);await writeFile(join(p.git.workspace,'.env'),'API_KEY=placeholder-only');await assert.rejects(()=>snapshot(p),/敏感文件/);assert.equal((await git(p.git.workspace,['diff','--cached','--name-only'])).trim(),'');await git(source,['worktree','remove','--force',p.git.workspace]);
});

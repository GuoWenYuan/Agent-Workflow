import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { validateConnection, callProvider } from '../server/providers.js';
import { git, prepareWorkspace, snapshot, submitApproved } from '../server/git.js';

async function fixture(t) { const dir = await mkdtemp(join(tmpdir(),'workflow-test-')); t.after(()=>rm(dir,{recursive:true,force:true})); const store=await new Store(dir).init(); return {dir,store,engine:new Engine(store)}; }
async function until(fn) { for(let i=0;i<100;i++){if(fn())return;await new Promise(r=>setTimeout(r,50));}throw new Error('Timed out'); }
// Local demo connection was removed; workflow tests need a real, testable connection.
function bindHarness(store, output = '阶段成果：按实现方式完成，见任务报告。') {
  const c = { id: 'harness-test', name: 'harness test', type: 'harness', tested: true, command: process.execPath, args: ['-e', `process.stdout.write(${JSON.stringify(output)})`], capabilities: [] };
  store.state.connections.push(c);
  for (const e of store.state.employees) e.connectionId = c.id;
  return c;
}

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
test('code-mode workflow cannot run before approval; review and final acceptance are separate gates',async t=>{
  const {store,engine}=await fixture(t);bindHarness(store);
  const p=engine.createProject({name:'背包模块',directory:'.',goal:'支持堆叠',employeeIds:store.state.employees.map(e=>e.id)});engine.buildPlan(p);
  assert.equal(p.status,'awaiting_start');assert(p.tasks.every(t=>t.status==='pending'));assert.equal(engine.active.size,0);
  await engine.decide(p.id,p.approvals[0].id,'approve');
  for(let stage=0;stage<2;stage++){await until(()=>p.approvals.at(-1).kind==='stage'&&p.approvals.at(-1).status==='pending');await until(()=>engine.active.size===0);await engine.decide(p.id,p.approvals.at(-1).id,'approve');}
  await until(()=>p.status==='awaiting_review');await until(()=>engine.active.size===0);
  assert.equal(p.tasks[3].status,'review');assert.equal(p.tasks[4].status,'pending');
  await engine.decide(p.id,p.approvals.at(-1).id,'approve');await until(()=>p.status==='awaiting_acceptance');await until(()=>engine.active.size===0);
  assert.notEqual(p.status,'completed');await engine.decide(p.id,p.approvals.at(-1).id,'approve');assert.equal(p.status,'completed');
  assert.equal(p.artifacts.length,5);assert(p.artifacts.every(a=>a.text.includes('阶段成果')));
});
test('rework invalidates approvals and resets downstream tasks',async t=>{
  const {store,engine}=await fixture(t);const p=engine.createProject({name:'test',goal:'g',directory:'.',employeeIds:store.state.employees.map(e=>e.id)});engine.buildPlan(p);
  p.tasks.forEach(t=>t.status='done');await engine.rework(p,p.tasks[2].id,'修正边界');assert.equal(p.tasks[0].status,'done');assert(p.tasks.slice(2).every(t=>t.status==='pending'));assert.equal(p.approvals[0].status,'superseded');
});
test('restart does not silently replay active work',async t=>{
  const {store,engine,dir}=await fixture(t);const p=engine.createProject({name:'test',goal:'g',directory:'.',employeeIds:store.state.employees.map(e=>e.id)});engine.buildPlan(p);p.status='running';p.tasks[0].status='running';await store.save();const restored=await new Store(dir).init();assert.equal(restored.state.projects[0].status,'paused');assert.equal(restored.state.projects[0].tasks[0].status,'blocked');
});
test('removed local demo connection cannot pretend to run',async()=>{
  await assert.rejects(()=>callProvider({type:'demo'},null,'hello',{demoDelay:1}),/未知接入类型/);
  assert.throws(()=>validateConnection({name:'本地演示',type:'demo'}),/API 或 Harness/);
});
test('new install has no connections and stored demo bindings are removed on load',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'workflow-test-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const store=await new Store(dir).init(),engine=new Engine(store);
  assert.equal(store.state.connections.length,0);
  assert(store.state.employees.length>0&&store.state.employees.every(e=>e.connectionId===null));
  assert.throws(()=>engine.connection(store.state.employees[2]),/还未配置接入/);
  store.state.connections.push({id:'demo',name:'本地演示',type:'demo',tested:true});
  store.state.employees[0].connectionId='demo';
  store.state.deletedProjects=[{id:'old',name:'旧群聊',directory:dir}];
  await store.save();
  const restored=await new Store(dir).init();
  assert.equal(restored.state.connections.length,0);
  assert(restored.state.employees.every(e=>e.connectionId===null));
  const visible=restored.publicState();
  assert.equal(visible.deletedProjects,undefined);
  assert(!JSON.stringify(visible).includes('本地演示'));
});
test('starting without a tested connection blocks the project with an actionable message',async t=>{
  const {store,engine,dir}=await fixture(t);
  const p=engine.createProject({name:'无接入',goal:'g',directory:dir,employeeIds:store.state.employees.map(e=>e.id)});engine.buildPlan(p);
  await engine.decide(p.id,p.approvals[0].id,'approve');
  await until(()=>p.status==='blocked');
  assert(engine.active.size===0);
  assert(p.tasks.every(t=>t.status!=='running'));
  assert(p.messages.some(m=>m.type==='event'&&/还未配置接入/.test(m.text)&&/执行停止/.test(m.text)));
});
test('group chat deletion needs confirmation, refuses running work and keeps local files and usage',async t=>{
  const {store,engine,dir}=await fixture(t);
  const source=join(dir,'project-dir');await mkdir(source);await writeFile(join(source,'keep.txt'),'keep');
  const p=engine.createProject({name:'删除群聊',goal:'g',directory:source,employeeIds:store.state.employees.map(e=>e.id)});engine.buildPlan(p);
  await assert.rejects(()=>engine.deleteProject(p.id,false),/确认/);
  assert(store.state.projects.some(x=>x.id===p.id));
  engine.active.set(p.id,new AbortController());
  await assert.rejects(()=>engine.deleteProject(p.id,true),/正在执行/);
  engine.active.delete(p.id);
  store.state.modelUsage.push({id:'usage',projectId:p.id,connectionId:'c',status:'succeeded'});
  await engine.deleteProject(p.id,true);
  await assert.rejects(()=>engine.deleteProject(p.id,true),/不存在/);
  assert(!store.state.projects.some(x=>x.id===p.id));
  assert.equal(store.state.deletedProjects.at(-1).directory,source);
  assert.equal(store.state.modelUsage.at(-1).projectId,p.id);
  assert.equal(await readFile(join(source,'keep.txt'),'utf8'),'keep');
  const restored=await new Store(dir).init();
  assert(!restored.publicState().projects.some(x=>x.id===p.id));
  assert.equal(restored.publicState().deletedProjects,undefined);
  assert.equal(restored.state.deletedProjects.at(-1).name,'删除群聊');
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

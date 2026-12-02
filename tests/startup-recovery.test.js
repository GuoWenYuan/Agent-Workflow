import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { git, prepareWorkspace } from '../server/git.js';
import { recoverStartupApproval } from '../server/startup-recovery.js';
async function fixture(t) {
 const dir=await mkdtemp(join(tmpdir(),'workflow-startup-')),source=join(dir,'source');await mkdir(source);
 await git(source,['init','-b','main']);await git(source,['config','user.name','Test']);await git(source,['config','user.email','test@example.invalid']);
 await writeFile(join(source,'base.txt'),'base');await git(source,['add','.']);await git(source,['commit','-m','base']);
 const store=await new Store(join(dir,'runtime')).init(),engine=new Engine(store);
 const p=engine.createProject({name:'test',directory:source,mode:'code',goal:'test',employeeIds:store.state.employees.map(e=>e.id)});
 const plan={id:'exact-plan',workflowVersion:2,summary:'approved scope',tasks:[
 {key:'impl',name:'实现',employeeId:store.state.employees[2].id,goal:'test',acceptance:'test',dependencies:[]},
 {key:'review',name:'核查',employeeId:store.state.employees[3].id,goal:'test',acceptance:'test',dependencies:['impl']},
 {key:'delivery',name:'交付',employeeId:store.state.employees[4].id,goal:'test',acceptance:'test',dependencies:['review']} ]};
 const a=engine.approval(p,'plan','具体计划','approved exact scope',{plan});p.status='awaiting_start';
 let runs=0;engine.run=async()=>{runs++};
 t.after(async()=>{await store.tail;await rm(dir,{recursive:true,force:true,maxRetries:3})});
 return {dir,source,store,engine,p,a,runs:()=>runs};
}
test('startup failure preserves exact approval through restart and resumes without empty approval or model calls',async t=>{
 const {source,store,engine,p,a,runs}=await fixture(t);
 await writeFile(join(source,'dirty.txt'),'user edit');
 await assert.rejects(engine.decide(p.id,a.id,'approve'),/未提交/);
 assert.equal(a.status,'approved');assert.equal(a.execution.status,'failed');assert.equal(p.tasks.length,0);assert.equal(runs(),0);
 const restored=await new Store(store.dir).init();assert.equal(restored.state.projects[0].approvals[0].status,'approved');
 await git(source,['add','dirty.txt']);await git(source,['commit','-m','preserve user edit']);
 await engine.resume(p);assert.equal(p.managedPlanId,a.plan.id);assert.equal(p.tasks.length,3);assert.equal(p.approvals.length,1);assert.equal(runs(),1);
 assert.equal(a.execution.status,'started');await assert.rejects(engine.decide(p.id,a.id,'approve'),/不能操作/);
});
test('missing association recovers registered worktree, keeps edits and requires exact verification before execution',async t=>{
 const {source,store,engine,p,a,runs}=await fixture(t);
 const prior=await prepareWorkspace(p,store.dir);await writeFile(join(prior.workspace,'old.txt'),'old unfinished result');
 await writeFile(join(source,'new.txt'),'new source');await git(source,['add','.']);await git(source,['commit','-m','advance']);
 await engine.decide(p.id,a.id,'approve');assert.equal(p.git.workspace,prior.workspace);assert.equal(p.git.base,prior.base);assert.equal(p.git.sourceAdvanced,true);
 assert.equal(await readFile(join(prior.workspace,'old.txt'),'utf8'),'old unfinished result');assert.equal(runs(),0);
 const check=p.approvals.at(-1);assert.equal(check.kind,'continue');assert.equal(check.startupApprovalId,a.id);assert.equal(a.execution.status,'awaiting_verification');
 await assert.rejects(engine.resume(p),/待确认/);
 await engine.decide(p.id,check.id,'approve');assert.equal(runs(),1);assert.equal(p.tasks.length,3);assert.equal(a.execution.status,'started');assert.match(p.tasks[0].resumeContext,/已有工作区核查/);
});
test('changed verification artifact invalidates approval and yields new material on resume',async t=>{
 const {store,engine,p,a,runs}=await fixture(t);const prior=await prepareWorkspace(p,store.dir);
 await engine.decide(p.id,a.id,'approve');const check=p.approvals.at(-1);
 await writeFile(join(prior.workspace,'later.txt'),'later edit');
 await assert.rejects(engine.decide(p.id,check.id,'approve'),/版本已变化/);assert.equal(check.status,'superseded');assert.equal(runs(),0);
 await engine.resume(p);assert.notEqual(p.approvals.at(-1).snapshot.hash,check.snapshot.hash);assert.equal(p.approvals.at(-1).status,'pending');assert.equal(p.tasks.length,3);
});
test('clear retains Git association and old files, but revokes authorization and checks workspace for new plan',async t=>{
 const {store,engine,p,a,runs}=await fixture(t);p.git=await prepareWorkspace(p,store.dir);const original=p.git.workspace;
 await writeFile(join(original,'keep.txt'),'keep');await engine.clearProject(p.id,true);
 assert.equal(p.git.workspace,original);assert.equal(p.approvals.length,0);assert.equal(p.workspaceNeedsVerification,true);
 const next=engine.approval(p,'plan','new plan','new scope',{plan:{...a.plan,id:'new-plan'}});
 await engine.decide(p.id,next.id,'approve');assert.equal(runs(),0);assert.equal(p.managedPlanId,'new-plan');assert.equal(await readFile(join(original,'keep.txt'),'utf8'),'keep');assert.equal(p.approvals.at(-1).startupApprovalId,next.id);
});
test('wrong branch, missing retained worktree and retained branch refuse unsafe recreation',async t=>{
 const {store,p,source}=await fixture(t);const original=await prepareWorkspace(p,store.dir);
 await git(original.workspace,['checkout','-b','other']);await assert.rejects(prepareWorkspace(p,store.dir),/分支不匹配/);
 await git(original.workspace,['checkout','workflow/'+p.id]);await git(source,['worktree','remove',original.workspace]);
 await assert.rejects(prepareWorkspace({...p,git:original},store.dir),/不会自动重建/);
 await assert.rejects(prepareWorkspace(p,store.dir),/分支仍存在/);
});
test('legacy failed startup restores evidenced exact plan and supersedes empty fallback only',()=>{
 const a={id:'plan',kind:'plan',title:'具体计划',status:'failed',at:1,decidedAt:2,plan:{id:'exact',tasks:[{}]},result:'项目仓库有未提交改动。请先处理'};
 const p={tasks:[],messages:[{type:'user',text:'具体计划：批准'}],approvals:[a,{kind:'start',at:3,status:'failed'}]};
 assert.equal(recoverStartupApproval(p),true);assert.equal(a.status,'approved');assert.equal(a.execution.status,'failed');assert.equal(p.approvals[1].status,'superseded');assert.equal(recoverStartupApproval(p),false);
 for(const patch of [{messages:[]},{needsReplan:true},{approvals:[{...a,status:'failed',kind:'submit'}]}])assert.equal(recoverStartupApproval({...p,...patch,tasks:[]}),false);
});
test('empty old startup cannot execute or masquerade as valid plan',async t=>{
 const {engine,p}=await fixture(t);p.approvals=[];const a=engine.approval(p,'start','empty','empty');
 await assert.rejects(engine.decide(p.id,a.id,'approve'),/没有任务/);assert.equal(p.status,'awaiting_start');
});

test('concurrent startup cannot create duplicate tasks and pause interrupts before dispatch',async t=>{
 const {engine,p,a,runs}=await fixture(t);a.status='approved';
 const originalSave=engine.save.bind(engine);let entered,release;const waiting=new Promise(r=>entered=r),gate=new Promise(r=>release=r);let first=true;
 engine.save=async()=>{if(first){first=false;entered();await gate;}return originalSave();};
 const start=engine.startApproved(p,a);await waiting;
 await assert.rejects(engine.resume(p),/停止尚未完成/);
 await engine.pause(p);release();await assert.rejects(start,/abort/i);
 assert.equal(p.status,'paused');assert.equal(a.status,'approved');assert.equal(a.execution.status,'failed');assert.equal(runs(),0);assert.equal(engine.active.size,0);assert.equal(p.tasks.length,0);
});
test('recorded target branch changes block workspace recovery without changing existing files',async t=>{
 const {p,store,source}=await fixture(t);p.git=await prepareWorkspace(p,store.dir);await writeFile(join(p.git.workspace,'keep.txt'),'keep');
 await git(source,['checkout','-b','new-target']);await assert.rejects(prepareWorkspace(p,store.dir),/目标分支已变化/);assert.equal(await readFile(join(p.git.workspace,'keep.txt'),'utf8'),'keep');
});

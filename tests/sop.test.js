import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { resultFields, taskContext, validateTaskResult } from '../server/blackboard.js';
import { git } from '../server/git.js';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-sop-'));
  const cwd = join(dir, 'project'); await mkdir(cwd);
  const store = await new Store(join(dir, 'runtime')).init(), engine = new Engine(store);
  t.after(async () => { await store.tail; await new Promise(r => setTimeout(r, 30)); await store.tail; await rm(dir, { recursive: true, force: true }); });
  store.state.connections.push({ id: 'mock', type: 'api', tested: true, model: 'mock', protocol: 'openai' });
  store.state.employees.forEach(e => e.connectionId = 'mock');
  const p = engine.createProject({ name: 'SOP', directory: cwd, goal: '当前需求', employeeIds: store.state.employees.map(e => e.id) }); engine.buildPlan(p);
  const proposal = { kind: 'plan', workflowVersion: 2, summary: '当前任务范围', tasks: [
    { key: 'impl', name: '实现', goal: '写入成果', acceptance: '真实文件', employeeId: store.state.employees[2].id, dependencies: [] },
    { key: 'review', name: '检查', goal: '独立读取', acceptance: '核查成果', employeeId: store.state.employees[3].id, dependencies: ['impl'] },
    { key: 'delivery', name: '交付', goal: '交付路径', acceptance: '等待验收', employeeId: store.state.employees[4].id, dependencies: ['review'] }
  ] };
  const calls = [];
  engine.invokeProvider = async (_c, prompt, options) => {
    calls.push({ prompt, options });
    if (prompt.includes('最新用户消息：')) { assert.equal(options.tools, undefined); return JSON.stringify(proposal); }
    if (prompt.startsWith('交付格式协商：')) { assert.equal(options.tools, undefined); return JSON.stringify({ kind: 'contract', fields: resultFields }); }
    if (prompt.startsWith('交付格式确认：')) { assert.equal(options.tools, undefined); return JSON.stringify({ kind: 'contract_ack', accepted: true, reason: '字段足够' }); }
    assert(!prompt.includes('无关聊天')); assert(!prompt.includes('其他项目知识')); assert(!prompt.includes('当前可派发：'));
    const task = p.tasks.find(x => x.id === options.taskId);
    if (task.role === '执行工程师') await options.tools.execute('write', { path: 'sop.txt', content: '真实成果' });
    if (task.role === 'Reviewer') { assert.match(await options.tools.execute('read', { path: 'sop.txt' }), /真实成果/); assert.equal(options.writable, false); }
    return JSON.stringify({ taskKey: task.key, status: 'completed', summary: '阶段完成', implementation: '执行人自主选择文件工具', artifacts: ['sop.txt'], evidence: ['真实工具检查'], issues: [], review: task.role === 'Reviewer' ? 'REVIEW_PASS' : '' });
  };
  return { store, engine, p, calls, cwd, proposal };
}
async function settled(engine, p) { for (let i = 0; i < 200; i++) { if (!engine.active.size && p.status !== 'running') return; await new Promise(r => setTimeout(r, 10)); } throw new Error('未结束'); }

test('SOP plans who does what, negotiates formats, hands off in dependency order and persists a routed blackboard', async t => {
  const { store, engine, p, calls, cwd } = await fixture(t);
  engine.message(p, '其他员工', '无关聊天'); p.knowledge.push({ text: '其他项目知识' });
  await engine.managerMessage(p, '当前需求');
  assert(!calls[0].prompt.includes('无关聊天')); assert(!p.approvals.at(-1).body.includes('实现：'));
  await engine.managerMessage(p, '确认'); await settled(engine, p);
  assert.equal(p.status, 'awaiting_acceptance'); assert.equal(await readFile(join(cwd, 'sop.txt'), 'utf8'), '真实成果');
  const tasks = p.tasks.filter(x => x.managed);
  assert(tasks.every(x => x.status === 'done' && x.contract.agreed && x.result));
  assert.equal(calls.filter(x => x.prompt.startsWith('交付格式协商：')).length, 0);
  assert.equal(calls.filter(x => x.prompt.startsWith('交付格式确认：')).length, 2);
  const dispatches = p.blackboard.events.filter(x => x.causeBy === 'dispatch'); assert.equal(dispatches.length, 3);
  assert.equal(dispatches[1].actorId, tasks[0].employeeId); assert.deepEqual(dispatches[1].sendTo, [tasks[1].employeeId]);
  assert(p.messages.some(m => m.actor === tasks[0].employeeName && m.text.includes('@' + tasks[1].employeeName)));
  assert.equal(p.messages.filter(m => m.type === 'task').length, 6);
  assert.equal(p.messages.filter(m => m.type === 'contract').length, 0);
  assert(p.blackboard.revisions.length >= 7);
  const reviewer = calls.find(x => x.prompt.startsWith('项目：') && x.options.taskId === tasks[1].id); assert(reviewer.prompt.includes('真实工具检查'));
  const restored = await new Store(store.dir).init(); assert.deepEqual(restored.state.projects[0].blackboard, p.blackboard);
});

test('unrecognized result is saved but cannot trigger downstream handoff', async t => {
  const { engine, p } = await fixture(t), original = engine.invokeProvider;
  engine.invokeProvider = async (c, prompt, options) => (prompt.startsWith('项目：') || prompt.startsWith('修正本任务')) ? '我完成了' : original(c, prompt, options);
  await engine.managerMessage(p, '需求'); await engine.managerMessage(p, '确认'); await settled(engine, p);
  assert.equal(p.status, 'blocked'); const task = p.tasks.find(x => x.managed);
  assert.equal(task.rawResult, '我完成了'); assert.equal(task.status, 'blocked');
  assert.equal(p.tasks.filter(x => x.managed && x.status === 'done').length, 0);
  assert.equal(p.blackboard.events.filter(x => x.causeBy === 'dispatch').length, 1);
});

test('workflow rollback retains file side effects and history, invalidates approval and requires verification', async t => {
  const { engine, p, cwd } = await fixture(t);
  await engine.managerMessage(p, '需求'); await engine.managerMessage(p, '确认'); await settled(engine, p);
  const target = p.blackboard.revisions.find(x => x.reason === '实现 执行完成'), count = p.blackboard.events.length;
  const versions = p.tasks.find(x => x.key === 'impl').versions.length;
  await engine.rollbackWorkflow(p, target.id);
  assert.equal(await readFile(join(cwd, 'sop.txt'), 'utf8'), '真实成果');
  assert.equal(p.status, 'awaiting_start'); assert.equal(p.approvals.at(-1).kind, 'continue');
  assert(p.tasks.filter(x => x.managed).every(x => x.status === 'pending'));
  assert.equal(p.tasks.find(x => x.key === 'impl').versions.length, versions);
  assert(p.blackboard.events.length > count); assert.equal(p.reviewedHash, undefined);
  await assert.rejects(engine.resume(p), /审批|不能直接恢复/);
});

test('contract refusal blocks execution, and scoped context omits unrelated inputs', async t => {
  const { engine, p, store } = await fixture(t), original = engine.invokeProvider;
  engine.invokeProvider = async (c, prompt, options) => prompt.startsWith('交付格式确认：') ? JSON.stringify({ kind: 'contract_ack', accepted: false, reason: '需要补充字段' }) : original(c, prompt, options);
  await engine.managerMessage(p, '需求'); await engine.managerMessage(p, '确认'); await settled(engine, p);
  assert.equal(p.status, 'blocked'); assert.equal(p.tasks.find(x => x.managed).fileOperations, undefined);
  const task = p.tasks.find(x => x.managed); p.decisions.push({ text: '仅当前任务', taskId: task.id }, { text: '其他任务', taskId: 'other' }, { text: '全局规范', scope: 'project' });
  const context = JSON.stringify(taskContext(p, task, store.state.employees[2])); assert(context.includes('仅当前任务')); assert(context.includes('全局规范')); assert(!context.includes('其他任务'));
  assert.throws(() => validateTaskResult({ taskKey: task.key }, task), /字段/);
});

test('SOP Review changes rerun implementation and Review without manager scheduling calls', async t => {
  const { engine, p, calls } = await fixture(t), original = engine.invokeProvider; let reviews = 0;
  engine.invokeProvider = async (c, prompt, options) => {
    if (prompt.startsWith('项目：') && prompt.includes('角色：Reviewer') && reviews++ === 0) return JSON.stringify({ taskKey: 'review', status: 'changes', summary: '需补充核查', implementation: '独立检查', artifacts: ['sop.txt'], evidence: ['已读取文件'], issues: ['补充验收证据'], review: 'REVIEW_CHANGES' });
    return original(c, prompt, options);
  };
  await engine.managerMessage(p, '需求'); await engine.managerMessage(p, '确认'); await settled(engine, p);
  assert.equal(p.status, 'awaiting_acceptance', p.messages.at(-1)?.text); assert.equal(reviews, 2);
  assert.equal(p.tasks.find(x => x.key === 'impl').versions.length, 2);
  assert(p.blackboard.events.some(x => x.causeBy === 'rework'));
  assert(!calls.some(x => x.prompt.includes('当前可派发：') || x.prompt.includes('可返工实现任务：')));
});

test('SOP code delivery freezes the reviewed snapshot and cannot submit a changed artifact', async t => {
  const { engine, p, cwd } = await fixture(t);
  await git(cwd, ['init', '-b', 'main']); await git(cwd, ['config', 'user.name', 'Test']); await git(cwd, ['config', 'user.email', 'test@example.invalid']);
  const { writeFile } = await import('node:fs/promises'); await writeFile(join(cwd, 'base.txt'), 'base'); await git(cwd, ['add', '.']); await git(cwd, ['commit', '-m', 'initial']);
  const base = (await git(cwd, ['rev-parse', 'HEAD'])).trim(); p.mode = 'code';
  await engine.managerMessage(p, '需求'); await engine.managerMessage(p, '确认'); await settled(engine, p);
  assert.equal(p.status, 'awaiting_submission'); assert.equal((await git(cwd, ['rev-parse', 'HEAD'])).trim(), base);
  await engine.prepareSubmission(p); const approval = p.approvals.at(-1); assert.equal(approval.snapshot.hash, p.reviewedHash);
  await writeFile(join(p.git.workspace, 'sop.txt'), '后续修改'); await engine.decide(p.id, approval.id, 'approve');
  assert.equal(approval.status, 'failed'); assert.equal((await git(cwd, ['rev-parse', 'HEAD'])).trim(), base);
  await git(cwd, ['worktree', 'remove', '--force', p.git.workspace]);
});

test('format confirmations group tasks by recipient and skip the same employee', async t => {
  const { engine, p, store, calls } = await fixture(t);
  const e = store.state.employees[2], other = store.state.employees[3];
  const task = { id: 'source', key: 'source', planId: 'p', employeeId: e.id, name: '上游', goal: 'goal', acceptance: 'a', dependencies: [] };
  p.tasks = [task, ...[other.id, other.id, e.id].map((employeeId, i) => ({ id: 'next' + i, key: 'next' + i, planId: 'p', employeeId, employeeName: store.state.employees.find(x => x.id === employeeId).name, goal: 'next', acceptance: 'a', dependencies: ['source'] }))];
  await engine.agreeContract(p, task, e, engine.connection(e), new AbortController().signal);
  assert.equal(calls.length, 1); assert.equal(task.contract.confirmations.length, 1); assert.deepEqual(task.contract.confirmations[0].taskIds, ['next0', 'next1']);
  assert.equal(p.messages.filter(x => x.type === 'contract').length, 0);
  assert.equal(task.contract.fields.length, 8);
});

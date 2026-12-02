import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { validatePlan, isPlanConfirmation } from '../server/planning.js';
import { git } from '../server/git.js';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-planning-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'project'); await mkdir(cwd);
  const store = await new Store(join(dir, 'runtime')).init(), engine = new Engine(store);
  store.state.connections.push({ id: 'mock', type: 'api', tested: true, model: 'mock', protocol: 'openai' });
  for (const e of store.state.employees) e.connectionId = 'mock';
  const extra = { ...store.state.employees[2], id: 'second-engineer', name: '另一位工程师', knowledge: [] }; store.state.employees.push(extra);
  const p = engine.createProject({ name: '群内计划', directory: cwd, goal: '旧需求', employeeIds: store.state.employees.map(e => e.id) }); engine.buildPlan(p);
  const proposal = { kind: 'plan', summary: '最新需求：任务编辑与名称展示', tasks: [
    { key: 'implementation', name: '任务编辑', employeeId: store.state.employees[2].id, goal: '实现当前需求', method: '修改任务接口', acceptance: '文件写入且读取检查通过', dependencies: [] },
    { key: 'review', name: '独立检查', employeeId: store.state.employees[3].id, goal: '核查任务编辑', method: '独立读取检查', acceptance: '实际文件符合需求', dependencies: ['implementation'] },
    { key: 'delivery', name: '整理交付', employeeId: store.state.employees[4].id, goal: '交付用户验收', method: '整理证据', acceptance: '提供成果路径与局限', dependencies: ['review'] }
  ] };
  const calls = [];
  engine.invokeProvider = async (_c, prompt, options) => {
    calls.push({ prompt, options });
    if (prompt.includes('最新用户消息：')) return JSON.stringify(proposal);
    if (prompt.includes('当前可派发：')) {
      const ready = JSON.parse(prompt.split('当前可派发：')[1].split('\n')[0]);
      return JSON.stringify({ kind: 'dispatch', taskId: ready[0].id, employeeId: ready[0].role === '执行工程师' ? extra.id : ready[0].employeeId, reason: '按成果依赖选择负责人' });
    }
    if (prompt.includes('角色：执行工程师')) {
      await options.tools.execute('write', { path: 'task.txt', content: '任务编辑完成' });
      assert.match(await options.tools.execute('read', { path: 'task.txt' }), /任务编辑完成/);
      return '已写入并读取核查任务文件';
    }
    if (prompt.includes('角色：Reviewer')) {
      assert.match(await options.tools.execute('read', { path: 'task.txt' }), /任务编辑完成/);
      assert.equal(options.writable, false);
      return '已独立读取实际文件，符合验收标准\nREVIEW_PASS';
    }
    return '交付文件 task.txt；检查为读取核查，未验证完整业务界面';
  };
  return { store, engine, p, proposal, calls, cwd, extra };
}
async function settled(engine) { for (let i = 0; i < 200; i++) { if (!engine.active.size) return; await new Promise(r => setTimeout(r, 10)); } throw new Error('执行未结束'); }

test('latest group request creates an exact plan, confirmation dispatches actual work and manager chooses a group member', async t => {
  const { engine, p, calls, cwd, extra } = await fixture(t);
  engine.message(p, '你', '最新任务：任务编辑与名称展示', 'user');
  await engine.managerMessage(p, '最新任务：任务编辑与名称展示');
  assert.match(calls[0].prompt, /最近群聊/); assert.match(calls[0].prompt, /最新任务：任务编辑与名称展示/);
  const approval = p.approvals.at(-1); assert.equal(approval.kind, 'plan');
  assert.match(approval.body, /验收/); assert.match(approval.body, /任务编辑/);
  assert.equal(p.tasks.filter(t => t.managed).length, 0);
  await assert.rejects(readFile(join(cwd, 'task.txt')), /ENOENT/);
  await engine.managerMessage(p, '没问题，按方案执行'); await settled(engine);
  assert.equal(approval.status, 'approved'); assert.equal(p.status, 'awaiting_acceptance');
  assert.equal(await readFile(join(cwd, 'task.txt'), 'utf8'), '任务编辑完成');
  assert.equal(p.tasks.find(t => t.managed && t.role === '执行工程师').employeeId, extra.id);
  assert.equal(p.tasks.filter(t => t.managed).length, 3);
  assert(p.tasks.filter(t => !t.managed).every(t => t.status === 'cancelled'));
  assert.equal(p.approvals.filter(a => a.kind === 'stage').length, 0);
  assert.equal(p.approvals.filter(a => a.kind === 'review').length, 0);
  assert.equal(calls.filter(c => c.prompt.includes('当前可派发：')).length, 3);
  assert(p.messages.some(m => /指派 另一位工程师/.test(m.text)));
  assert.notEqual(p.status, 'completed');
  await assert.rejects(engine.managerMessage(p, '批准'), /没有唯一/);
  await engine.decide(p.id, p.approvals.at(-1).id, 'approve'); assert.equal(p.status, 'completed');
});

test('invalid or ambiguous proposals and deleted assignees never authorize work', async t => {
  const { engine, p, store } = await fixture(t);
  engine.invokeProvider = async () => '建议分发任务';
  await assert.rejects(engine.managerMessage(p, '请规划'), /结构化/);
  assert.equal(p.approvals.filter(a => a.kind === 'plan').length, 0);
  await assert.rejects(engine.managerMessage(p, '分发任务并开始执行吧'), /没有唯一/);
  const { proposal } = await fixture(t);
  engine.invokeProvider = async () => JSON.stringify(proposal);
  // Proposal references the other fixture's employees and cannot cross group boundaries.
  await assert.rejects(engine.managerMessage(p, '请规划'), /群内员工/);
  const own = { ...proposal, tasks: proposal.tasks.map((x, i) => ({ ...x, employeeId: store.state.employees[i + 2].id })) };
  engine.invokeProvider = async () => JSON.stringify(own);
  await engine.managerMessage(p, '请规划');
  const a = p.approvals.at(-1); store.state.employees = store.state.employees.filter(e => e.id !== own.tasks[0].employeeId);
  await assert.rejects(engine.decide(p.id, a.id, 'approve'), /群内员工/);
  assert.equal(a.status, 'pending'); assert(!p.tasks.some(t => t.managed));
});

test('dependency validation requires independent review of every implementation and rejects cycles', async t => {
  const { proposal, store } = await fixture(t);
  assert.equal(validatePlan(proposal, store.state.employees).length, 3);
  const cycle = structuredClone(proposal); cycle.tasks[0].dependencies = ['delivery'];
  assert.throws(() => validatePlan(cycle, store.state.employees), /循环/);
  const unreviewed = structuredClone(proposal); unreviewed.tasks[1].dependencies = [];
  assert.throws(() => validatePlan(unreviewed, store.state.employees), /独立 Review/);
  for (const text of ['没问题，按方案执行', '分发任务并开始执行吧', '确认', '同意，开始执行']) assert(isPlanConfirmation(text));
  for (const text of ['可以修改第一项吗？', '按方案执行，但删除全部历史', '不同意', '批准提交']) assert(!isPlanConfirmation(text));
});

test('manager coordinates review changes and reruns implementation then independent review', async t => {
  const { engine, p, calls, proposal } = await fixture(t);
  const original = engine.invokeProvider; let reviews = 0;
  engine.invokeProvider = async (c, prompt, options) => {
    if (prompt.includes('角色：Reviewer') && reviews++ === 0) return '文件需补充说明\nREVIEW_CHANGES';
    if (prompt.includes('可返工实现任务：')) {
      const candidates = JSON.parse(prompt.split('可返工实现任务：')[1].split('\n')[0]);
      return JSON.stringify({ kind: 'rework', taskId: candidates[0].id, reason: '补齐说明并读取复查' });
    }
    return original(c, prompt, options);
  };
  await engine.managerMessage(p, '任务编辑'); await engine.decide(p.id, p.approvals.at(-1).id, 'approve'); await settled(engine);
  assert.equal(p.status, 'awaiting_acceptance'); assert.equal(reviews, 2);
  assert.equal(calls.filter(c => c.prompt.includes('角色：执行工程师')).length, 2);
  assert(p.messages.some(m => /安排.*返工/.test(m.text)));
  assert.equal(p.tasks.find(t => t.planId && t.role === 'Reviewer').rounds, 1);
  assert.equal(proposal.tasks.length, 3);
});

test('an unrecognized review cannot advance to delivery', async t => {
  const { engine, p } = await fixture(t); const original = engine.invokeProvider;
  engine.invokeProvider = async (c, prompt, options) => prompt.includes('角色：Reviewer') ? '看起来可以' : original(c, prompt, options);
  await engine.managerMessage(p, '任务编辑'); await engine.managerMessage(p, '确认'); await settled(engine);
  assert.equal(p.status, 'awaiting_decision');
  assert.equal(p.tasks.find(t => t.managed && t.role === '交付负责人').status, 'pending');
  assert.match(p.approvals.at(-1).title, /结论不明确/);
});

test('group HTTP route plans from latest context and chat confirmation performs real API file work', async t => {
  const { store, cwd, proposal } = await fixture(t);
  store.state.projects = []; const prompts = [];
  const model = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const payload = JSON.parse(raw), prompt = payload.messages.find(m => m.role === 'user').content; prompts.push(prompt);
    let content;
    if (prompt.includes('最新用户消息：')) content = JSON.stringify(proposal);
    else if (prompt.includes('当前可派发：')) {
      const ready = JSON.parse(prompt.split('当前可派发：')[1].split('\n')[0]);
      content = JSON.stringify({ kind: 'dispatch', taskId: ready[0].id, employeeId: ready[0].employeeId, reason: '依赖已满足，实际派发' });
    } else if (prompt.includes('角色：执行工程师') && !payload.messages.some(m => m.role === 'tool')) {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ choices: [{ message: { content: null, tool_calls: [{ id: 'write-task', type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: 'http-task.txt', content: '由群聊确认后实际写入' }) } }] } }] }));
    } else if (prompt.includes('角色：Reviewer') && !payload.messages.some(m => m.role === 'tool')) {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ choices: [{ message: { content: null, tool_calls: [{ id: 'read-task', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'http-task.txt' }) } }] } }] }));
    } else if (prompt.includes('角色：Reviewer')) content = '实际工具已读取成果\nREVIEW_PASS';
    else content = '已完成本次任务，见实际文件工具输出';
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise(r => model.listen(0, '127.0.0.1', r)); t.after(() => new Promise(r => model.close(r)));
  Object.assign(store.state.connections[0], { baseUrl: `http://127.0.0.1:${model.address().port}/v1`, name: '模拟工具服务', stream: false }); await store.save();
  const reservation = http.createServer(); await new Promise(r => reservation.listen(0, '127.0.0.1', r)); const port = reservation.address().port; await new Promise(r => reservation.close(r));
  const child = spawn(process.execPath, ['server/index.js'], { cwd: process.cwd(), env: { ...process.env, WORKFLOW_PORT: String(port), WORKFLOW_DATA_DIR: store.dir }, windowsHide: true, stdio: 'ignore' });
  t.after(async () => { if (child.exitCode === null) { child.kill(); await new Promise(r => child.once('exit', r)); } });
  const base = `http://127.0.0.1:${port}`; let token;
  for (let i = 0; i < 100; i++) { try { token = (await (await fetch(base + '/api/session')).json()).token; break; } catch {} await new Promise(r => setTimeout(r, 20)); }
  assert(token);
  const post = async (path, data) => { const response = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-workflow-token': token }, body: JSON.stringify(data) }); const result = await response.json(); assert.equal(response.status, 200, result.error); return result; };
  const created = await post('/api/projects', { name: 'HTTP 规划', directory: cwd, goal: '最新任务：任务编辑', employeeIds: store.state.employees.map(e => e.id) });
  assert.equal(created.state.projects[0].approvals.at(-1).kind, 'plan');
  await post('/api/message', { projectId: created.id, text: '@林策 优化任务名称显示' });
  assert(prompts.some(p => /最新用户消息：优化任务名称显示/.test(p)));
  await post('/api/message', { projectId: created.id, text: '没问题，按方案执行' });
  let state;
  for (let i = 0; i < 200; i++) { state = await (await fetch(base + '/api/state')).json(); if (state.projects[0].status === 'awaiting_acceptance' && !state.activity.length) break; await new Promise(r => setTimeout(r, 20)); }
  assert.equal(state.projects[0].status, 'awaiting_acceptance');
  assert.equal(await readFile(join(cwd, 'http-task.txt'), 'utf8'), '由群聊确认后实际写入');
  assert.equal(state.projects[0].tasks.filter(t => t.managed && t.status === 'done').length, 3);
  assert.equal(state.projects[0].approvals.filter(a => a.kind === 'plan' && a.status === 'approved').length, 1);
  assert.equal(state.projects[0].usage.calls, 10);
});

test('managed code delivery still requires approval of the reviewed exact snapshot before integration', async t => {
  const { engine, p, cwd, store } = await fixture(t);
  await git(cwd, ['init', '-b', 'main']); await git(cwd, ['config', 'user.name', 'Test']); await git(cwd, ['config', 'user.email', 'test@example.invalid']);
  await writeFile(join(cwd, 'base.txt'), 'base'); await git(cwd, ['add', '.']); await git(cwd, ['commit', '-m', 'initial']);
  const base = (await git(cwd, ['rev-parse', 'HEAD'])).trim(); p.mode = 'code';
  await engine.managerMessage(p, '任务编辑'); await engine.managerMessage(p, '确认'); await settled(engine);
  assert.equal(p.status, 'awaiting_submission'); assert.equal((await git(cwd, ['rev-parse', 'HEAD'])).trim(), base);
  assert.equal((await git(p.git.workspace, ['rev-parse', 'HEAD'])).trim(), base);
  await engine.prepareSubmission(p); const approval = p.approvals.at(-1);
  assert.equal(approval.kind, 'submit'); assert.equal(approval.snapshot.hash, p.reviewedHash);
  await writeFile(join(p.git.workspace, 'task.txt'), '后续编辑');
  await engine.decide(p.id, approval.id, 'approve'); assert.equal(approval.status, 'failed');
  assert.equal((await git(cwd, ['rev-parse', 'HEAD'])).trim(), base);
  await writeFile(join(p.git.workspace, 'task.txt'), '任务编辑完成');
  await engine.prepareSubmission(p); await engine.decide(p.id, p.approvals.at(-1).id, 'approve');
  assert.equal(p.status, 'awaiting_acceptance'); assert.notEqual((await git(cwd, ['rev-parse', 'HEAD'])).trim(), base);
  assert.equal(store.activity.size, 0);
  await git(cwd, ['worktree', 'remove', p.git.workspace]);
});

test('paused planning cannot accept a late proposal or silently start work', async t => {
  const { engine, p, proposal } = await fixture(t); let started;
  const ready = new Promise(r => { started = r; });
  engine.invokeProvider = async (_c, _prompt, options) => { started(); await new Promise(r => options.signal.addEventListener('abort', r, { once: true })); return JSON.stringify(proposal); };
  const pending = engine.managerMessage(p, '任务编辑'); await ready; await engine.pause(p);
  await assert.rejects(pending, /停止|aborted/); assert.equal(p.status, 'paused');
  assert(!p.tasks.some(t => t.managed)); assert.equal(engine.active.size, 0);
});

test('malformed real-model dependency shapes are corrected before any approval or dispatch', async t => {
  const { engine, p, proposal, cwd } = await fixture(t); const original = engine.invokeProvider;
  let repairCalls = 0;
  engine.invokeProvider = async (c, prompt, options) => {
    if (prompt.includes('修正刚才的任务计划')) {
      repairCalls++; assert.match(prompt, /dependencies 须为字符串标识数组/);
      assert.equal(p.tasks.filter(t => t.managed).length, 0);
      assert.equal(p.approvals.filter(a => a.kind === 'plan').length, 0);
      return JSON.stringify(proposal);
    }
    if (prompt.includes('最新用户消息：')) { const malformed = structuredClone(proposal); malformed.tasks[0].dependencies = null; return JSON.stringify(malformed); }
    return original(c, prompt, options);
  };
  await engine.managerMessage(p, '最新任务');
  assert.equal(repairCalls, 1); assert.equal(p.status, 'awaiting_start');
  assert.equal(p.planningRequest.attempts.length, 2); assert.match(p.planningRequest.attempts[0].error, /dependencies/);
  await assert.rejects(readFile(join(cwd, 'task.txt')), /ENOENT/);
  await engine.managerMessage(p, '确认'); await settled(engine);
  assert.equal(await readFile(join(cwd, 'task.txt'), 'utf8'), '任务编辑完成');
});

test('format correction is bounded and resume retries saved planning instead of approving a template', async t => {
  const { engine, p, proposal } = await fixture(t); let calls = 0;
  engine.invokeProvider = async () => { calls++; const bad = structuredClone(proposal); delete bad.tasks[0].dependencies; return JSON.stringify(bad); };
  await assert.rejects(engine.managerMessage(p, '需要真实执行的最新任务'), /dependencies/);
  assert.equal(calls, 3); assert.equal(p.status, 'blocked'); assert.equal(p.planningRequest.status, 'failed');
  assert.equal(p.planningRequest.text, '需要真实执行的最新任务'); assert(!p.tasks.some(t => t.managed));
  engine.invokeProvider = async (_c, prompt) => { assert.match(prompt, /最新用户消息：需要真实执行的最新任务/); return JSON.stringify(proposal); };
  await engine.resume(p);
  assert.equal(p.approvals.at(-1).kind, 'plan'); assert.equal(p.status, 'awaiting_start');
  assert(!p.tasks.some(t => t.managed));
});

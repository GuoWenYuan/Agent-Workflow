import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { validatePlan, isPlanConfirmation, isResumeRequest } from '../server/planning.js';
import { git } from '../server/git.js';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-planning-'));
  const cwd = join(dir, 'project'); await mkdir(cwd);
  const store = await new Store(join(dir, 'runtime')).init(), engine = new Engine(store);
  t.after(async () => { await settled(engine); await store.tail; await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); });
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
  store.state.projects = []; const prompts = []; let failDirect = true;
  const model = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const payload = JSON.parse(raw), prompt = payload.messages.find(m => m.role === 'user').content; prompts.push(prompt);
    if (prompt.includes('用户直接指令：') && failDirect) {
      failDirect = false; res.writeHead(429, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: { message: '模型额度不足' } }));
    }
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
  const failedResponse = await fetch(base + '/api/message', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-workflow-token': token }, body: JSON.stringify({ projectId: created.id, text: '@陈砚 完成直接任务' }) });
  assert.equal(failedResponse.status, 400);
  state = await (await fetch(base + '/api/state')).json();
  const directTask = state.projects[0].tasks.find(t => t.direct); assert.equal(directTask.status, 'blocked');
  const resumed = await post('/api/project/action', { projectId: created.id, action: 'resume', taskId: directTask.id });
  assert.equal(resumed.state.projects[0].tasks.find(t => t.id === directTask.id).status, 'done');
  assert.equal(resumed.state.projects[0].tasks.filter(t => t.direct).length, 1);
  assert(prompts.some(prompt => /用户直接指令：@陈砚 完成直接任务/.test(prompt) && /接续当前任务/.test(prompt)));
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

test('continue after provider failure resumes the same persisted task with partial files and completed tasks intact', async t => {
  const { engine, store, p, cwd } = await fixture(t);
  await engine.managerMessage(p, '最新任务');
  const original = engine.invokeProvider; let failed = false;
  engine.invokeProvider = async (c, prompt, options) => {
    if (prompt.includes('角色：执行工程师') && !failed) {
      failed = true;
      await options.tools.execute('write', { path: 'partial.txt', content: '已完成的第一步' });
      options.onProgress?.('第一步已写入，下一步需要完成任务文件');
      throw new Error('模型额度不足');
    }
    return original(c, prompt, options);
  };
  await engine.managerMessage(p, '确认'); await settled(engine);
  for (let i = 0; p.status !== 'blocked' && i < 100; i++) await new Promise(r => setTimeout(r, 10));
  await store.tail;
  assert.equal(p.status, 'blocked');
  const task = p.tasks.find(t => t.managed && t.role === '执行工程师'), taskId = task.id;
  const restored = await new Store(store.dir).init(), resumed = new Engine(restored), project = restored.state.projects.find(x => x.id === p.id);
  let implementationCalls = 0;
  resumed.invokeProvider = async (c, prompt, options) => {
    if (prompt.includes('角色：执行工程师')) {
      implementationCalls++;
      assert.equal(options.taskId, taskId); assert.match(prompt, /接续当前任务/); assert.match(prompt, /partial.txt/); assert.match(prompt, /第一步已写入/);
      assert.equal(await readFile(join(cwd, 'partial.txt'), 'utf8'), '已完成的第一步');
    }
    return original(c, prompt, options);
  };
  await resumed.managerMessage(project, '继续'); await settled(resumed);
  assert.equal(project.status, 'awaiting_acceptance'); assert.equal(implementationCalls, 1);
  assert.equal(project.tasks.find(x => x.id === taskId).status, 'done');
  assert.equal(project.tasks.filter(t => t.managed).length, 3);
  assert(!project.approvals.some(a => a.kind === 'continue'));
  await assert.rejects(resumed.managerMessage(project, '继续'), /不能直接恢复/);
});

test('direct failure continues the existing task without plan approval or rerunning completed work', async t => {
  const { engine, p, cwd, store } = await fixture(t);
  const employee = store.state.employees[2]; let calls = 0;
  engine.invokeProvider = async (_c, prompt, options) => {
    calls++;
    if (calls === 1) { await options.tools.execute('write', { path: 'direct.txt', content: '部分成果' }); throw new Error('连接中断'); }
    assert.match(prompt, /用户直接指令：完成直接任务/); assert.match(prompt, /接续当前任务/); assert.match(prompt, /direct.txt/);
    assert.equal(await readFile(join(cwd, 'direct.txt'), 'utf8'), '部分成果');
    await options.tools.execute('edit', { path: 'direct.txt', oldText: '部分成果', newText: '完整成果' }); return '已核查并完成剩余工作';
  };
  await assert.rejects(engine.directWork(p, employee, '完成直接任务'), /连接中断/);
  const task = p.tasks.find(t => t.direct), count = p.tasks.length;
  await engine.managerMessage(p, '继续当前任务');
  assert.equal(p.tasks.length, count); assert.equal(task.status, 'done'); assert.equal(task.fileOperations.length, 2);
  assert.equal(await readFile(join(cwd, 'direct.txt'), 'utf8'), '完整成果');
  assert.equal(p.status, 'awaiting_start'); assert.equal(task.rounds, 0);
});

test('continue preserves approval and budget gates and completed task versions', async t => {
  const { engine, p } = await fixture(t);
  await engine.managerMessage(p, '最新任务');
  p.status = 'blocked';
  await assert.rejects(engine.managerMessage(p, '继续'), /审批/);
  await engine.managerMessage(p, '确认'); await settled(engine);
  const tasks = structuredClone(p.tasks);
  p.status = 'blocked';
  await assert.rejects(engine.managerMessage(p, '继续'), /审批/);
  p.approvals.at(-1).status = 'superseded'; p.limits.calls = p.usage.calls || 1; p.usage.calls = p.limits.calls;
  await assert.rejects(engine.managerMessage(p, '继续'), /预算/);
  assert.deepEqual(p.tasks, tasks);
  for (const text of ['继续', '请继续执行吧！', '@林策 继续当前任务', '重试']) assert(isResumeRequest(text));
  for (const text of ['继续增加一个功能', '不要继续', '继续并提交', '模型为何不能继续']) assert(!isResumeRequest(text));
});


test('task recovery selects the exact interrupted direct task after restart, including the same employee', async t => {
  const { store, engine, p } = await fixture(t), employee = store.state.employees[2];
  engine.invokeProvider = async () => { throw new Error('模拟异常中断'); };
  for (const goal of ['任务甲', '任务乙']) await assert.rejects(engine.directWork(p, employee, goal), /模拟异常/);
  const tasks = p.tasks.filter(x => x.direct), ids = tasks.map(x => x.id);
  tasks[1].status = 'running'; await store.save();
  const restored = await new Store(store.dir).init(), resumed = new Engine(restored), project = restored.state.projects[0];
  assert.equal(project.tasks.find(x => x.id === ids[1]).status, 'blocked');
  let calls = 0;
  resumed.invokeProvider = async (_c, prompt, options) => { calls++; assert.equal(options.taskId, ids[1]); assert.match(prompt, /接续当前任务/); return '已核对现有成果并完成任务乙'; };
  await assert.rejects(resumed.resume(project), /多个直接任务/);
  await assert.rejects(resumed.resume(project, undefined, 'missing'), /任务已变化/);
  await resumed.resume(project, undefined, ids[1]);
  assert.equal(calls, 1);
  assert.equal(project.tasks.find(x => x.id === ids[0]).status, 'blocked');
  assert.equal(project.tasks.find(x => x.id === ids[1]).status, 'done');
  assert.equal(project.tasks.filter(x => x.direct).length, 2);
  await assert.rejects(resumed.resume(project, undefined, ids[1]), /任务已变化/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, readFile, writeFile, mkdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalTools } from '../server/local-tools.js';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-tools-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'project'); await mkdir(cwd);
  const changes = [], backupDir = join(dir, 'backups');
  const tools = await createLocalTools({ cwd, changes, backupDir, writable: true, secrets: ['local-private-value'] });
  return { dir, cwd, tools, changes, backupDir };
}

test('direct work with no observable progress stops, records its reason and clears busy state', async t => {
  const { dir, cwd } = await fixture(t);
  const store = await new Store(join(dir, 'idle-runtime')).init(), engine = new Engine(store);
  const c = { id: 'idle-api', type: 'api', tested: true, model: 'mock', protocol: 'openai' };
  store.state.connections.push(c); const e = store.state.employees[2]; e.connectionId = c.id;
  const p = engine.createProject({ name: 'idle direct work', directory: cwd, goal: 'wait', employeeIds: store.state.employees.map(e => e.id) });
  p.taskLimits.idleMinutes = .002;
  engine.invokeProvider = async (_connection, _prompt, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
  });
  await assert.rejects(engine.directWork(p, e, '执行检查'), /连续无有效进展/);
  assert.equal(p.tasks.at(-1).status, 'blocked');
  assert.match(p.tasks.at(-1).report, /连续无有效进展/);
  assert(p.messages.some(m => m.text.includes('连续无有效进展')));
  assert.equal(store.activity.size, 0); assert.equal(engine.directActive.size, 0);
});

test('local read/write/edit/list perform real changes and undo preserves the original', async t => {
  const { cwd, tools, changes } = await fixture(t);
  await writeFile(join(cwd, 'file.txt'), 'first\r\nsecond\r\n');
  assert.match(await tools.execute('read', { path: 'file.txt', offset: 2, limit: 1 }), /2: second/);
  await tools.execute('edit', { path: 'file.txt', oldText: 'second', newText: 'updated' });
  await tools.execute('write', { path: 'new/file.txt', content: 'new' });
  assert.equal(await readFile(join(cwd, 'file.txt'), 'utf8'), 'first\r\nupdated\r\n');
  assert.match(await tools.execute('list', { path: '.' }), /new\//);
  assert.equal(changes.length, 2);
  assert.equal(await tools.undo(), 2);
  assert.equal(await readFile(join(cwd, 'file.txt'), 'utf8'), 'first\r\nsecond\r\n');
  await assert.rejects(readFile(join(cwd, 'new/file.txt')), { code: 'ENOENT' });
  assert.equal(await tools.undo(), 0);
});

test('tool permissions, traversal, links, credentials, ambiguous edits and abort are enforced', async t => {
  const { cwd, dir, tools } = await fixture(t);
  await writeFile(join(cwd, 'file.txt'), 'same same');
  await assert.rejects(tools.execute('edit', { path: 'file.txt', oldText: 'same', newText: 'other' }), /唯一/);
  await assert.rejects(tools.execute('read', { path: '../outside.txt' }), /超出/);
  for (const path of ['.env', '.git/config', '.workflow/state.json', 'secrets.local.json']) await assert.rejects(tools.execute('write', { path, content: 'placeholder' }), /禁止/);
  await assert.rejects(tools.execute('write', { path: 'key.txt', content: 'local-private-value' }), /凭据/);
  await writeFile(join(cwd, 'private.txt'), 'local-private-value');
  await assert.rejects(tools.execute('read', { path: 'private.txt' }), /凭据/);
  const readonly = await createLocalTools({ cwd });
  await assert.rejects(readonly.execute('write', { path: 'file.txt', content: 'overwrite' }), /权限/);
  await assert.rejects(tools.execute('bash', { path: '.' }), /权限/);
  const outside = join(dir, 'outside'); await mkdir(outside); await symlink(outside, join(cwd, 'linked'), 'junction');
  await assert.rejects(tools.execute('write', { path: 'linked/file.txt', content: 'outside' }), /链接/);
  const controller = new AbortController(); controller.abort();
  const stopped = await createLocalTools({ cwd, signal: controller.signal });
  await assert.rejects(stopped.execute('read', { path: 'file.txt' }), { name: 'AbortError' });
});

test('undo checks all file versions before changes and never overwrites later user edits', async t => {
  const { cwd, tools } = await fixture(t);
  await tools.execute('write', { path: 'one.txt', content: 'one' });
  await tools.execute('write', { path: 'two.txt', content: 'two' });
  await writeFile(join(cwd, 'two.txt'), 'user edit');
  await assert.rejects(tools.undo(), /后续修改/);
  assert.equal(await readFile(join(cwd, 'one.txt'), 'utf8'), 'one');
  assert.equal(await readFile(join(cwd, 'two.txt'), 'utf8'), 'user edit');
});

test('managed workspaces inside runtime directory are usable while their internal runtime files stay protected', async t => {
  const { dir } = await fixture(t);
  const cwd = join(dir, '.workflow', 'workspaces', 'project'); await mkdir(cwd, { recursive: true });
  const tools = await createLocalTools({ cwd, writable: true, changes: [], backupDir: join(dir, 'backup') });
  await tools.execute('write', { path: 'source.txt', content: 'worktree source' });
  assert.match(await tools.execute('read', { path: 'source.txt' }), /worktree source/);
  await assert.rejects(tools.execute('write', { path: '.workflow/state.json', content: '{}' }), /禁止/);
});

test('all API protocols directly work without startup approval, account each round and support rework/undo', async t => {
  for (const protocol of ['openai', 'responses', 'anthropic', 'gemini']) await t.test(protocol, async t => {
    const { dir, cwd } = await fixture(t); let requests = 0;
    const server = http.createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw); requests++;
      const text = '实际本地文件已写入，未运行命令测试。', args = { path: 'result.txt', content: requests <= 2 ? 'version one' : 'version two' };
      const usingTool = requests % 2 === 1;
      let result;
      if (protocol === 'openai') {
        assert.equal(body.stream, true); assert(body.tools.some(t => t.function.name === 'write'));
        if (!usingTool) assert(body.messages.some(m => m.role === 'tool' && m.content.includes('已写入')));
        result = { choices: [{ message: usingTool ? { content: '', reasoning_content: 'plan', tool_calls: [{ id: 'call', type: 'function', function: { name: 'write', arguments: JSON.stringify(args) } }] } : { content: text }, finish_reason: usingTool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } };
      } else if (protocol === 'responses') {
        assert.match(req.url, /responses/); if (!usingTool) assert(body.input.some(i => i.type === 'function_call_output'));
        result = { status: 'completed', output: usingTool ? [{ type: 'function_call', call_id: 'call', name: 'write', arguments: JSON.stringify(args) }] : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } };
      } else if (protocol === 'anthropic') {
        assert(body.tools.some(t => t.name === 'write' && t.input_schema)); if (!usingTool) assert(body.messages.at(-1).content.some(c => c.type === 'tool_result'));
        result = { content: usingTool ? [{ type: 'tool_use', id: 'call', name: 'write', input: args }] : [{ type: 'text', text }], stop_reason: usingTool ? 'tool_use' : 'end_turn', usage: { input_tokens: 10, output_tokens: 2 } };
      } else {
        assert.match(req.url, /streamGenerateContent\?alt=sse/); if (!usingTool) assert(body.contents.at(-1).parts.some(p => p.functionResponse));
        result = { candidates: [{ content: { parts: usingTool ? [{ functionCall: { name: 'write', args }, thoughtSignature: 'opaque-signature' }] : [{ text }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 } };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(result));
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    t.after(async () => { await new Promise(r => { server.close(r); server.closeAllConnections(); }); });
    const store = await new Store(join(dir, 'runtime')).init(), engine = new Engine(store);
    const c = { id: 'api', name: 'local mock', type: 'api', protocol, model: 'm', tested: true, baseUrl: `http://127.0.0.1:${server.address().port}/v1` }; store.state.connections.push(c);
    const e = store.state.employees.find(e => e.role === '执行工程师'); e.connectionId = c.id;
    const p = engine.createProject({ name: 'tools', goal: 'write files', directory: cwd, employeeIds: store.state.employees.map(e => e.id) }); engine.buildPlan(p);
    const task = await engine.directWork(p, e, '@' + e.name + ' 写入 result.txt');
    assert.equal(p.status, 'awaiting_start'); assert.equal(p.approvals[0].status, 'pending'); assert.equal(task.status, 'done');
    assert.equal(await readFile(join(cwd, 'result.txt'), 'utf8'), 'version one');
    assert.equal(store.state.modelUsage.length, 2); assert.equal(p.usage.calls, 2); assert.equal(p.usage.modelUsage.totalTokens, 24); assert.equal(store.activity.size, 0);
    await engine.rework(p, task.id, '更新文件'); assert.equal(await readFile(join(cwd, 'result.txt'), 'utf8'), 'version two');
    assert.equal(task.versions.length, 2); assert.equal(p.usage.calls, 4);
    const restored = await new Store(store.dir).init(); await new Engine(restored).undoDirect(restored.state.projects[0], task.id);
    await assert.rejects(readFile(join(cwd, 'result.txt')), { code: 'ENOENT' });
    assert.equal(restored.state.projects[0].tasks.at(-1).status, 'cancelled');
  });
});

test('API tool loop stops at project call budget and preserves already written files', async t => {
  const { dir, cwd } = await fixture(t);
  const store = await new Store(join(dir, 'runtime')).init(), engine = new Engine(store);
  const c = { id: 'api', type: 'api', protocol: 'openai', model: 'm', tested: true };
  store.state.connections.push(c); const e = store.state.employees[2]; e.connectionId = c.id;
  const p = engine.createProject({ name: 'budget', goal: 'g', directory: cwd, employeeIds: store.state.employees.map(e => e.id), maxCalls: 1 }); engine.buildPlan(p);
  // Use a local HTTP stub rather than replacing the tool loop or budget accounting.
  const server = http.createServer((req, res) => res.end(JSON.stringify({ choices: [{ message: { tool_calls: [{ id: 'c', function: { name: 'write', arguments: JSON.stringify({ path: 'partial.txt', content: 'saved' }) } }] } }] })));
  await new Promise(r => server.listen(0, '127.0.0.1', r)); c.baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise(r => { server.close(r); server.closeAllConnections(); }));
  await assert.rejects(engine.directWork(p, e, 'write file'), /预算/);
  assert.equal(await readFile(join(cwd, 'partial.txt'), 'utf8'), 'saved'); assert.equal(p.tasks.at(-1).status, 'blocked');
  assert.equal(p.usage.calls, 1); assert.equal(store.activity.size, 0);
  await engine.undoDirect(p, p.tasks.at(-1).id); await assert.rejects(readFile(join(cwd, 'partial.txt')), { code: 'ENOENT' });
});

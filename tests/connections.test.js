import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callProvider, listModels, validateConnection } from '../server/providers.js';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';

async function mock(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${server.address().port}/v1`;
}
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-features-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = await new Store(dir).init();
  return { store, dir, engine: new Engine(store) };
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn) { for (let i = 0; i < 100; i++) { if (fn()) return; await delay(20); } throw new Error('Timed out'); }

test('HTTP API addresses allow loopback and private IPv4 ranges but reject public hosts', () => {
  const connection = baseUrl => validateConnection({ name: 'private API', type: 'api', baseUrl, model: 'm', protocol: 'responses' });
  for (const host of ['localhost', '127.0.0.1', '[::1]', '10.0.0.0', '10.255.255.255', '172.16.0.0', '172.31.255.255', '192.168.0.0', '192.168.255.255']) {
    assert.equal(connection(`http://${host}:9500/v1`).baseUrl, `http://${host}:9500/v1`);
  }
  assert.equal(connection('http://10.1.10.42:9500').baseUrl, 'http://10.1.10.42:9500');
  for (const host of ['example.com', '10.example.com', '10.1.10.42.example.com', '9.255.255.255', '11.0.0.0', '172.15.255.255', '172.32.0.0', '192.167.255.255', '192.169.0.0', '169.254.1.1', '0.0.0.0', '[2001:db8::1]']) {
    assert.throws(() => connection(`http://${host}:9500/v1`), /HTTPS/);
    assert.equal(connection(`https://${host}:9500/v1`).type, 'api');
  }
  for (const baseUrl of ['ftp://10.1.10.42', 'http://user:pass@10.1.10.42', 'http://10.1.10.42?token=placeholder', 'http://10.1.10.42#fragment']) {
    assert.throws(() => connection(baseUrl), /HTTP\(S\)/);
  }
  assert.throws(() => connection('http://10.1.10.42:9500/v1/responses'), /基础地址/);
});

test('API protocols send correct routes and consume fragmented streams', async t => {
  for (const protocol of ['openai', 'responses', 'anthropic', 'gemini']) await t.test(protocol, async t => {
    const baseUrl = await mock(t, async (req, res) => {
      let raw = ''; for await (const c of req) raw += c;
      const body = JSON.parse(raw);
      const paths = { openai: '/v1/chat/completions', responses: '/v1/responses', anthropic: '/v1/messages', gemini: '/v1/models/test-model:streamGenerateContent?alt=sse' };
      assert.equal(req.url, paths[protocol]);
      if (protocol === 'anthropic') { assert.equal(req.headers['anthropic-version'], '2023-06-01'); assert.equal(body.max_tokens, 4096); }
      if (protocol === 'responses') assert.equal(body.input, 'prompt');
      if (protocol === 'gemini') assert.equal(body.contents[0].parts[0].text, 'prompt');
      const frames = {
        openai: [{ choices: [{ delta: { content: '你好' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }],
        responses: [{ type: 'response.output_text.delta', delta: '你好' }, { type: 'response.completed', response: { usage: { total_tokens: 3 } } }],
        anthropic: [{ type: 'content_block_delta', delta: { type: 'text_delta', text: '你好' } }, { type: 'message_stop' }],
        gemini: [{ candidates: [{ content: { parts: [{ text: '你好' }] } }] }, { candidates: [{ finishReason: 'STOP' }] }]
      };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const data = Buffer.from(frames[protocol].map(f => `data: ${JSON.stringify(f)}\r\n\r\n`).join(''));
      // Split both UTF-8 text and event boundaries across network writes.
      for (let i = 0; i < data.length; i += 3) { res.write(data.subarray(i, i + 3)); await delay(1); }
      res.end();
    });
    const progress = [];
    const result = await callProvider(validateConnection({ name: 'test', type: 'api', protocol, baseUrl, model: 'test-model' }), null, 'prompt', { onProgress: c => progress.push(c) });
    assert.equal(result, '你好'); assert.equal(progress.join(''), '你好');
  });
});

test('non-streaming API compatibility and model discovery', async t => {
  const baseUrl = await mock(t, (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/models') res.end(JSON.stringify({ models: [{ name: 'models/m', displayName: 'Model M' }] }));
    else res.end(JSON.stringify({ choices: [{ message: { content: 'complete' } }] }));
  });
  const c = validateConnection({ name: 'local', type: 'api', baseUrl, model: 'm', stream: false });
  assert.equal(await callProvider(c, null, 'hello'), 'complete');
  assert.deepEqual(await listModels({ ...c, model: '' }), [{ id: 'm', name: 'Model M' }]);
});

test('truncated stream and HTTP failures cannot become completed output', async t => {
  const baseUrl = await mock(t, (req, res) => {
    if (req.url.endsWith('/models')) { res.writeHead(401); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
  });
  const c = validateConnection({ name: 'local', type: 'api', baseUrl, model: 'm' });
  await assert.rejects(() => callProvider(c, null, 'hello'), /中断/);
  await assert.rejects(() => listModels(c), /HTTP 401/);
});

test('deletion requires one confirmation, stops active task and preserves history', async t => {
  const { store, engine, dir } = await fixture(t);
  // The local demo connection was removed, so this test binds a real channel that stays busy.
  const channel = { id: 'harness-busy', name: 'harness busy', type: 'harness', tested: true, command: process.execPath, args: ['-e', 'setTimeout(() => process.stdout.write("working"), 5000)'], capabilities: [] };
  store.state.connections.push(channel);
  for (const employee of store.state.employees) employee.connectionId = channel.id;
  const e = store.state.employees[0];
  const p = engine.createProject({ name: 'deletion', goal: 'g', directory: '.', employeeIds: store.state.employees.map(e => e.id) }); engine.buildPlan(p);
  store.state.employeeChats[e.id] = [{ text: 'preserved history' }]; e.knowledge.push({ text: 'preserved experience' });
  await assert.rejects(() => engine.deleteEmployee(e.id, false), /确认/);
  await engine.decide(p.id, p.approvals[0].id, 'approve');
  await until(() => store.activity.has(e.id));
  assert.equal(store.publicState().activity[0].phase, 'waiting');
  await engine.deleteEmployee(e.id, true);
  assert(!store.state.employees.some(x => x.id === e.id));
  assert(store.state.presets.every(x => !x.employeeIds.includes(e.id)));
  assert.equal(p.tasks[0].employeeId, null); assert.equal(p.tasks[0].status, 'blocked');
  assert.equal(store.state.employeeChats[e.id][0].text, 'preserved history');
  assert.equal(store.state.deletedEmployees[0].knowledge[0].text, 'preserved experience');
  await until(() => !store.activity.has(e.id) && !engine.active.has(p.id));
  await until(() => p.messages.some(m => m.text.startsWith('执行停止：')));
  await store.tail;
  assert.equal(p.tasks[0].versions.length, 0);
  assert.equal(p.status, 'paused');
  await assert.rejects(() => engine.resume(p), /分配/);
  const restored = await new Store(dir).init(); assert.equal(restored.publicState().activity.length, 0);
  assert.equal(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).activity, undefined);
});

test('Harness and chat calls publish progress and clear activity on failure or cancellation', async t => {
  const { store, engine } = await fixture(t); const e = store.state.employees[0];
  const c = { type: 'harness', id: 'h', command: process.execPath, args: ['-e', 'process.stdout.write("working");setTimeout(()=>{},5000)'] };
  const promise = engine.invoke(e, c, 'hello'); const stopped = assert.rejects(promise, /abort|停止/i);
  await until(() => store.activity.get(e.id)?.phase === 'receiving');
  assert(store.publicState().activity[0].outputChars > 0);
  await assert.rejects(() => engine.invoke(e, c, 'duplicate'), /正在工作/);
  await engine.deleteEmployee(e.id, true); await stopped; assert.equal(store.activity.size, 0);
  const other = store.state.employees[0];
  await assert.rejects(() => engine.invoke(other, { ...c, args: ['-e', 'process.exit(2)'] }, 'fail'), /命令退出/);
  assert.equal(store.activity.size, 0); assert(store.state.employeeChats[other.id].at(-1).text.includes('调用失败'));
});

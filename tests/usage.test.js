import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeUsage, summarizeUsage } from '../server/usage.js';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';

async function fixture(t, handler) {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-usage-'));
  const server = http.createServer(handler);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(async () => { await new Promise(r => { server.close(r); server.closeAllConnections(); }); await rm(dir, { recursive: true, force: true }); });
  const store = await new Store(dir).init();
  return { dir, store, engine: new Engine(store), connection: { id: 'api', name: 'test API', type: 'api', model: 'm', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, protocol: 'openai' } };
}
test('protocol counters normalize cache and reasoning without inventing missing fields', () => {
  assert.deepEqual(normalizeUsage('openai', { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 80 } }), { inputTokens: 100, outputTokens: 20, totalTokens: 120, cacheReadTokens: 80, cacheWriteTokens: null, cacheHitRate: .8 });
  assert.equal(normalizeUsage('responses', { input_tokens: 50, output_tokens: 5, input_tokens_details: { cached_tokens: 0 } }).cacheHitRate, 0);
  assert.deepEqual(normalizeUsage('anthropic', { input_tokens: 20, output_tokens: 10, cache_read_input_tokens: 60, cache_creation_input_tokens: 20 }), { inputTokens: 100, outputTokens: 10, totalTokens: 110, cacheReadTokens: 60, cacheWriteTokens: 20, cacheHitRate: .6 });
  assert.equal(normalizeUsage('gemini', { promptTokenCount: 100, candidatesTokenCount: 10, thoughtsTokenCount: 5, totalTokenCount: 115, cachedContentTokenCount: 30 }).outputTokens, 15);
  assert.equal(normalizeUsage('openai', { prompt_tokens: 100, prompt_cache_hit_tokens: 50 }).cacheHitRate, .5);
  assert.equal(normalizeUsage('openai', { prompt_tokens: 100 }).cacheHitRate, null);
  assert.equal(normalizeUsage('openai', { prompt_tokens: 0, completion_tokens: 0 }).totalTokens, 0);
  assert.equal(normalizeUsage('openai', { prompt_tokens: -1, completion_tokens: '20', total_tokens: Infinity }).totalTokens, null);
  assert.equal(normalizeUsage('openai', { prompt_tokens: 10, prompt_cache_hit_tokens: 11 }).cacheHitRate, null);
});
test('aggregate hit rate is weighted and excludes unknown cache reports', () => {
  const records = [normalizeUsage('openai', { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 90 }), normalizeUsage('openai', { prompt_tokens: 900, completion_tokens: 10, prompt_cache_hit_tokens: 90 }), normalizeUsage('openai', { prompt_tokens: 1000, completion_tokens: 10 }), normalizeUsage('openai')];
  const s = summarizeUsage(records);
  assert.equal(s.cacheHitRate, .18); assert.equal(s.cacheInputTokens, 1000); assert.equal(s.inputTokens, 2000); assert.equal(s.reported, 3); assert.equal(s.cacheSamples, 2);
  assert.equal(summarizeUsage([]).totalTokens, null);
});
test('all protocols collect fragmented cumulative SSE counters once per request', async t => {
  const fixtures = {
    openai: [{ choices: [{ delta: { content: 'hello' }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_tokens_details: { cached_tokens: 80 } } }, { choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_tokens_details: { cached_tokens: 80 } } }],
    responses: [{ type: 'response.output_text.delta', delta: 'hello' }, { type: 'response.completed', response: { usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110, input_tokens_details: { cached_tokens: 80 } } } }],
    anthropic: [{ type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 80, cache_creation_input_tokens: 10 } } }, { type: 'content_block_delta', delta: { text: 'hello' } }, { type: 'message_delta', usage: { output_tokens: 10 } }, { type: 'message_stop' }],
    gemini: [{ candidates: [{ content: { parts: [{ text: 'hello' }] } }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 2, cachedContentTokenCount: 80 } }, { candidates: [{ finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 8, thoughtsTokenCount: 2, totalTokenCount: 110, cachedContentTokenCount: 80 } }]
  };
  for (const protocol of Object.keys(fixtures)) await t.test(protocol, async t => {
    const { engine, store, connection, dir } = await fixture(t, async (req, res) => {
      let body = ''; for await (const chunk of req) body += chunk;
      if (protocol === 'openai') assert.equal(JSON.parse(body).stream_options.include_usage, true);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const data = fixtures[protocol].map(f => `data: ${JSON.stringify(f)}\r\n\r\n`).join('');
      for (let i = 0; i < data.length; i += 13) res.write(data.slice(i, i + 13));
      res.end();
    });
    const p = engine.createProject({ name: 'usage', goal: 'g', directory: '.', employeeIds: store.state.employees.map(e => e.id) });
    assert.equal(await engine.invoke(store.state.employees[0], { ...connection, protocol }, 'private prompt', { projectId: p.id }), 'hello');
    const r = store.state.modelUsage[0];
    assert.equal(store.state.modelUsage.length, 1); assert.equal(r.inputTokens, 100); assert.equal(r.outputTokens, 10); assert.equal(r.totalTokens, 110); assert.equal(r.cacheHitRate, .8); assert.equal(r.status, 'succeeded');
    assert.equal(p.usage.modelTokens, 110);
    const restored = await new Store(dir).init(); assert.equal(restored.state.modelUsage[0].totalTokens, 110);
    const persisted = await readFile(join(dir, 'state.json'), 'utf8'); assert(!persisted.includes('private prompt')); assert(!JSON.stringify(r).includes('hello'));
  });
});
test('JSON, missing usage, failed and truncated requests remain distinguishable', async t => {
  let mode = 'json';
  const { engine, store, connection } = await fixture(t, (req, res) => {
    if (mode === 'failed') { res.writeHead(429); res.end(); return; }
    if (mode === 'truncated') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end('data: {"choices":[{"delta":{"content":"partial"}}],"usage":{"prompt_tokens":50,"completion_tokens":2}}\n\n'); return; }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }], ...(mode === 'json' ? { usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } } : {}) }));
  });
  await engine.invokeProvider(connection, 'test', { kind: 'test' });
  mode = 'missing'; await engine.invokeProvider(connection, 'test');
  mode = 'failed'; await assert.rejects(() => engine.invokeProvider(connection, 'test'), /429/);
  mode = 'truncated'; await assert.rejects(() => engine.invokeProvider(connection, 'test'), /中断/);
  assert.equal(store.state.modelUsage[0].kind, 'test'); assert.equal(store.state.modelUsage[0].totalTokens, 12);
  assert.equal(store.state.modelUsage[1].totalTokens, null); assert.equal(store.state.modelUsage[1].status, 'succeeded');
  assert.equal(store.state.modelUsage[2].status, 'failed'); assert.equal(store.state.modelUsage[2].totalTokens, null);
  assert.equal(store.state.modelUsage[3].status, 'failed'); assert.equal(store.state.modelUsage[3].totalTokens, 52);
  const before = store.state.modelUsage.length; assert.equal(await engine.invokeProvider({ type: 'harness', command: process.execPath, args: ['-e', 'process.stdout.write("harness-output")'] }, null, {}), 'harness-output'); assert.equal(store.state.modelUsage.length, before);
});
test('cancellation retains reported consumption and restart marks unfinished calls', async t => {
  const controller = new AbortController();
  const { engine, store, connection, dir } = await fixture(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"hello"}}],"usage":{"prompt_tokens":10,"completion_tokens":1}}\n\n');
  });
  await assert.rejects(() => engine.invokeProvider(connection, 'cancel', { signal: controller.signal, onUsage: () => controller.abort() }), /abort/i);
  assert.equal(store.state.modelUsage[0].status, 'cancelled'); assert.equal(store.state.modelUsage[0].totalTokens, 11);
  store.state.modelUsage.push({ id: 'unfinished', status: 'running', totalTokens: null }); await store.save();
  const restored = await new Store(dir).init(); assert.equal(restored.state.modelUsage[1].status, 'interrupted');
});

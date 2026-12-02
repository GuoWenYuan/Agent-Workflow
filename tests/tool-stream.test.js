import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { callProvider } from '../server/providers.js';

async function mock(t, protocol, truncate = false) {
  let rounds = 0;
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const body = JSON.parse(raw), tool = ++rounds === 1;
    if (protocol !== 'gemini') assert.equal(body.stream, true);
    else assert.match(req.url, /streamGenerateContent\?alt=sse/);
    const args = { path: 'file.txt' };
    let events;
    if (protocol === 'openai') {
      if (tool) events = [
        { choices: [{ delta: { content: '准备', reasoning_content: 'opaque', tool_calls: [{ index: 1, id: 'b', function: { name: 'read', arguments: '{"path":' } }, { index: 0, id: 'a', function: { name: 'read', arguments: '{"path":' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"file.txt"}' } }, { index: 1, function: { arguments: '"file.txt"}' } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] }
      ];
      else { assert.equal(body.messages.filter(m => m.role === 'tool').length, 2); assert.equal(body.messages.find(m => m.tool_calls)?.reasoning_content, 'opaque'); events = [{ choices: [{ delta: { content: '完成' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2 } }]; }
    } else if (protocol === 'responses') {
      const response = { status: 'completed', output: tool ? [{ type: 'reasoning', id: 'r', encrypted_content: 'opaque' }, { type: 'function_call', call_id: 'a', name: 'read', arguments: JSON.stringify(args) }] : [{ type: 'message', content: [{ type: 'output_text', text: '完成' }] }], usage: { input_tokens: 10, output_tokens: 2 } };
      if (!tool) assert(body.input.some(x => x.encrypted_content === 'opaque'));
      events = [...(!tool ? [{ type: 'response.output_text.delta', delta: '完成' }] : []), { type: 'response.completed', response }];
    } else if (protocol === 'anthropic') {
      if (!tool) assert(body.messages.some(x => x.content.some(c => c.type === 'thinking' && c.signature === 'opaque')));
      events = [{ type: 'message_start', message: { id: 'm', content: [], usage: { input_tokens: 10 } } }, ...(tool ? [
        { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'private' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'opaque' } },
        { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'a', name: 'read', input: {} } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"file.txt"}' } }
      ] : [{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '完成' } }]), { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 2 } }, { type: 'message_stop' }];
    } else {
      if (!tool) assert(body.contents.some(c => c.parts.some(p => p.thoughtSignature === 'opaque')));
      events = [{ candidates: [{ content: { parts: tool ? [{ functionCall: { id: 'a', name: 'read', args }, thoughtSignature: 'opaque' }] : [{ text: '完成' }] } }] }, { candidates: [{ finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 } }];
    }
    if (truncate) events = events.slice(0, -1);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const bytes = Buffer.from(events.map(e => 'data: ' + JSON.stringify(e) + '\r\n\r\n').join(''));
    for (let i = 0; i < bytes.length; i += 3) res.write(bytes.subarray(i, i + 3));
    res.end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => { server.close(r); server.closeAllConnections(); }));
  return { id: 'mock', type: 'api', protocol, model: 'm', baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}
for (const protocol of ['openai', 'responses', 'anthropic', 'gemini']) {
  test(`${protocol} fragmented tool streams execute only complete calls, retain protocol state and report usage`, async t => {
    const c = await mock(t, protocol), progress = [], usage = []; let executions = 0;
    const result = await callProvider(c, null, 'task', { tools: { definitions: [{ name: 'read', parameters: { type: 'object' } }], execute: async (name, args) => { assert.equal(name, 'read'); assert.equal(args.path, 'file.txt'); executions++; return 'file'; } }, onProgress: x => progress.push(x), onUsage: x => usage.push(x) });
    assert.equal(result, '完成'); assert.equal(executions, protocol === 'openai' ? 2 : 1);
    assert.equal(progress.filter(x => x === '完成').length, 1); assert(!progress.join('').includes('private')); assert(!progress.join('').includes('opaque')); assert(usage.length > 0);
  });
  test(`${protocol} truncated tool streams never execute partial actions`, async t => {
    const c = await mock(t, protocol, true); let executions = 0;
    await assert.rejects(callProvider(c, null, 'task', { tools: { definitions: [{ name: 'read', parameters: { type: 'object' } }], execute: async () => { executions++; return 'file'; } } }), /中断/);
    assert.equal(executions, 0);
  });
}

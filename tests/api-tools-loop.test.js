import test from 'node:test';
import assert from 'node:assert/strict';
import { runApiTools } from '../server/api-tools.js';

const definitions = [{ name: 'read', description: 'Read a file', parameters: { type: 'object', properties: {} } }];
for (const protocol of ['openai', 'responses', 'anthropic', 'gemini']) {
  test(`${protocol} continues past 24 rounds and 32 calls in a round`, async () => {
    let requests = 0, executions = 0;
    const result = await runApiTools({ protocol, model: 'mock' }, 'read files', {
      cwd: '.', tools: { definitions, execute: async () => { executions++; return 'file contents ' + executions; } }
    }, async () => {
      requests++;
      const calls = requests <= 30 ? Array.from({ length: requests === 1 ? 40 : 1 }, (_, i) => ({ id: `call-${requests}-${i}`, name: 'read', arguments: '{}' })) : [];
      if (protocol === 'openai') return { choices: [{ message: { content: calls.length ? '' : 'done', tool_calls: calls.map(c => ({ id: c.id, function: c })) } }] };
      if (protocol === 'responses') return { status: 'completed', output: calls.length ? calls.map(c => ({ type: 'function_call', call_id: c.id, ...c })) : [{ content: [{ type: 'output_text', text: 'done' }] }] };
      if (protocol === 'anthropic') return { content: calls.length ? calls.map(c => ({ type: 'tool_use', id: c.id, name: c.name, input: {} })) : [{ type: 'text', text: 'done' }] };
      return { candidates: [{ content: { parts: calls.length ? calls.map(c => ({ functionCall: { id: c.id, name: c.name, args: {} } })) : [{ text: 'done' }] }, finishReason: 'STOP' }] };
    });
    assert.equal(result, 'done'); assert.equal(requests, 31); assert.equal(executions, 69);
  });
}

test('an ongoing loop stops on cancellation without executing further tools', async () => {
  const controller = new AbortController(); let executions = 0, requests = 0;
  await assert.rejects(runApiTools({ protocol: 'openai', model: 'mock' }, 'read files', {
    cwd: '.', signal: controller.signal,
    tools: { definitions, execute: async () => { if (++executions === 30) controller.abort(); return 'file contents ' + executions; } }
  }, async () => {
    requests++;
    return { choices: [{ message: { tool_calls: [{ id: 'call', function: { name: 'read', arguments: '{}' } }] } }] };
  }), { name: 'AbortError' });
  assert.equal(requests, 30); assert.equal(executions, 30);
});

test('tool rounds expose execution followed by waiting for the next model response', async () => {
  const phases = []; let requests = 0;
  await runApiTools({ protocol: 'openai', model: 'mock' }, 'read files', {
    cwd: '.', onPhase: (phase, name) => phases.push([phase, name]),
    tools: { definitions, execute: async () => 'contents' }
  }, async () => ++requests === 1 ? { choices: [{ message: { tool_calls: [{ id: 'call', function: { name: 'read', arguments: '{}' } }] } }] } : { choices: [{ message: { content: 'done' } }] });
  assert.deepEqual(phases, [['waiting', undefined], ['tool', 'read'], ['waiting', undefined]]);
});

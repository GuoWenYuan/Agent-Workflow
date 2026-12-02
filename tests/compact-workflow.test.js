import test from 'node:test';
import assert from 'node:assert/strict';
import { parseStructuredObject } from '../server/structured-json.js';
import { runApiTools } from '../server/api-tools.js';
import { compactToolHistory } from '../server/tool-history.js';
import { compactContract, validateTaskResult } from '../server/blackboard.js';

test('structured results accept one fenced object with prose, preserve strings and reject ambiguity', () => {
  assert.deepEqual(parseStructuredObject('交付如下。\n```json\n{"summary":"escaped \\\" } {", "nested":{"x":1}}\n```\n结束'), { summary: 'escaped \" } {', nested: { x: 1 } });
  assert.deepEqual(parseStructuredObject('{"ok":true}'), { ok: true });
  for (const input of ['{"a":1} {"b":2}', '```json\n{"a":1}\n```\n```json\n{"b":2}\n```', '{"a":1', '[{"a":1}]', '{oops} {"a":1}', '只有说明']) assert.throws(() => parseStructuredObject(input));
});

test('tool compaction removes complete rounds and keeps recent call pairs and observed evidence', () => {
  const history = [{ role: 'user', text: 'original task' }];
  for (let i = 0; i < 12; i++) history.push({ role: 'assistant', text: 'step ' + i, reasoning: 'private-' + i, calls: [{ id: 'c' + i, name: 'read', arguments: JSON.stringify({ path: 'file' + i }) }] }, { role: 'tool', id: 'c' + i, name: 'read', text: 'observed ' + i });
  const result = compactToolHistory(history);
  assert(result.compacted); assert.equal(result.history[0].text, 'original task'); assert.equal(result.history[1].role, 'user');
  assert(result.checkpoint.includes('file0')); assert(!result.checkpoint.includes('private-'));
  const kept = result.history.slice(2); assert.equal(kept.length, 16);
  for (let i = 0; i < kept.length; i += 2) assert.equal(kept[i].calls[0].id, kept[i + 1].id);
  assert.equal(kept[0].reasoning, 'private-4');
});

for (const protocol of ['openai', 'responses', 'anthropic', 'gemini']) test(`${protocol} bounds full tool history including arguments while preserving recent protocol state`, async () => {
  let rounds = 0, compactions = 0, maxSize = 0;
  const defs = [{ name: 'write', parameters: { type: 'object' } }];
  const result = await runApiTools({ protocol, model: 'mock' }, 'original task', { cwd: '.', tools: { definitions: defs, execute: async () => 'observed write' }, onContextCompacted: () => compactions++ }, async payload => {
    maxSize = Math.max(maxSize, JSON.stringify(payload).length);
    rounds++;
    const call = { id: 'c' + rounds, name: 'write', arguments: JSON.stringify({ path: 'file' + rounds, content: 'x'.repeat(14000) }) };
    const done = rounds === 21;
    if (protocol === 'openai') return { choices: [{ message: done ? { content: 'done' } : { tool_calls: [{ id: call.id, function: call }], reasoning_content: 'opaque' }, finish_reason: done ? 'stop' : 'tool_calls' }] };
    if (protocol === 'responses') return { status: 'completed', output: done ? [{ content: [{ type: 'output_text', text: 'done' }] }] : [{ type: 'reasoning', encrypted_content: 'opaque' }, { type: 'function_call', call_id: call.id, ...call }] };
    if (protocol === 'anthropic') return { content: done ? [{ type: 'text', text: 'done' }] : [{ type: 'thinking', thinking: 'private', signature: 'opaque' }, { type: 'tool_use', id: call.id, name: call.name, input: JSON.parse(call.arguments) }] };
    return { candidates: [{ content: { parts: done ? [{ text: 'done' }] : [{ functionCall: { id: call.id, name: call.name, args: JSON.parse(call.arguments) }, thoughtSignature: 'opaque' }] }, finishReason: 'STOP' }] };
  });
  assert.equal(result, 'done'); assert(compactions > 0); assert(maxSize < 76000, `payload grew to ${maxSize}`);
});

test('repeated identical checks warn without reexecution, then stop despite varying durations', async () => {
  let executions = 0, requests = 0;
  await assert.rejects(runApiTools({ protocol: 'openai', model: 'mock' }, 'task', { tools: { definitions: [{ name: 'bash' }], execute: async () => JSON.stringify({ output: 'same', exit_code: 0, wall_time_seconds: ++executions }) } }, async () => {
    requests++; return { choices: [{ message: { tool_calls: [{ id: 'c' + requests, function: { name: 'bash', arguments: '{"command":"npm test"}' } }] } }] };
  }), /重复相同工具检查/);
  assert.equal(executions, 3); assert.equal(requests, 5);
});

test('fixed compact contract rejects extra fields and oversized report but preserves validation', () => {
  const task = { key: 'a', role: '执行工程师', contract: compactContract() }, value = { taskKey: 'a', status: 'completed', summary: '完成', implementation: '文件工具', artifacts: ['report.md'], evidence: ['真实结果'], issues: [], review: '' };
  assert.equal(validateTaskResult(value, task), value);
  assert.throws(() => validateTaskResult({ ...value, moreFields: [] }, task), /未约定/);
  assert.throws(() => validateTaskResult({ ...value, summary: 'x'.repeat(601) }, task), /过长/);
  assert.throws(() => validateTaskResult({ ...value, evidence: Array(13).fill('test') }, task), /最多/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { createLocalTools } from '../server/local-tools.js';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';

async function fixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-bash-')), cwd = join(dir, 'project'); await mkdir(cwd);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const shellRuns = [], changes = [];
  const tools = await createLocalTools({ cwd, commands: true, writable: true, backupDir: join(dir, 'backup'), shellRuns, changes, ...options });
  return { dir, cwd, tools, shellRuns };
}

test('four coding tools are available and real Bash reports cwd, stdout, stderr and failed exit codes', async t => {
  const { cwd, tools, shellRuns } = await fixture(t);
  for (const name of ['read', 'bash', 'edit', 'write']) assert(tools.definitions.some(t => t.name === name));
  const result = JSON.parse(await tools.execute('bash', { command: `node -e 'process.stdout.write(process.cwd()); process.stderr.write(" stderr"); process.exit(7)'` }));
  assert(result.output.toLowerCase().includes((await realpath(cwd)).toLowerCase())); assert(result.output.includes('stderr')); assert.equal(result.exit_code, 7);
  assert.equal(shellRuns[0].status, 'failed'); assert.equal(shellRuns[0].result.exit_code, 7);
  assert(shellRuns[0].finishedAt); assert(result.wall_time_seconds >= 0);
  const success = JSON.parse(await tools.execute('bash', { command: 'printf "LOCAL_TEST_OK"', timeout: 5 }));
  assert.equal(success.exit_code, 0); assert.equal(success.output, 'LOCAL_TEST_OK');
});

test('Bash stdout and logs redact split credentials and shell does not inherit API environment variables', async t => {
  const progress = [], secret = 'test-private-shell-value';
  const { tools, shellRuns } = await fixture(t, { secrets: [secret], onProgress: text => progress.push(text) });
  const result = JSON.parse(await tools.execute('bash', { command: `printf "test-private-"; sleep 0.03; printf "shell-value"` }));
  assert(!result.output.includes(secret)); assert.match(result.output, /密钥已隐藏/); assert(!progress.join('').includes(secret)); assert(!JSON.stringify(shellRuns).includes(secret));
  await assert.rejects(tools.execute('bash', { command: 'printf ' + secret }), /凭据/);
  const env = JSON.parse(await tools.execute('bash', { command: `node -e 'process.stdout.write(String(process.env.WORKFLOW_DATA_DIR)+"|"+String(process.env.OPENAI_API_KEY))'` }));
  assert.equal(env.output, 'undefined|undefined');
});

test('Bash validates permission, command and timeout and blocks obvious history/submission/deletion commands', async t => {
  const { cwd, tools, shellRuns } = await fixture(t);
  const readOnly = await createLocalTools({ cwd });
  await assert.rejects(readOnly.execute('bash', { command: 'printf no' }), /权限/);
  for (const command of ['git commit -m x', 'git -C . push', 'git reset --hard', 'git clean -fd', 'rm -rf .']) await assert.rejects(tools.execute('bash', { command }), /命令涉及/);
  for (const timeout of [0, -1, 3601, '1']) await assert.rejects(tools.execute('bash', { command: 'printf x', timeout }), /超时/);
  await assert.rejects(tools.execute('bash', { command: '' }), /command/);
  assert.equal(shellRuns.length, 0);
});

test('Bash timeout and cancellation stop the process tree and preserve an honest stopped result', async t => {
  const { tools, shellRuns } = await fixture(t);
  await assert.rejects(tools.execute('bash', { command: 'sleep 30', timeout: .15 }), /超时/);
  assert.equal(shellRuns[0].status, 'failed');
  const controller = new AbortController();
  const { cwd } = await fixture(t);
  const stopped = await createLocalTools({ cwd, commands: true, signal: controller.signal });
  const promise = stopped.execute('bash', { command: 'sleep 30' }); setTimeout(() => controller.abort(), 150);
  await assert.rejects(promise, /停止/);
});

test('Bash output is bounded and reports truncation', async t => {
  const { tools } = await fixture(t);
  const result = JSON.parse(await tools.execute('bash', { command: `node -e 'process.stdout.write("x".repeat(160000))'` }));
  assert.equal(result.exit_code, 0); assert.equal(result.truncated, true); assert(result.output.length <= 50000); assert.equal(result.output_bytes, 160000);
});

test('Bash timeout kills child processes before they can write a later marker', async t => {
  const { cwd, tools } = await fixture(t);
  await assert.rejects(tools.execute('bash', { command: '(sleep 1; printf orphan > marker.txt) & wait', timeout: .15 }), /超时/);
  await new Promise(r => setTimeout(r, 1100));
  await assert.rejects(readFile(join(cwd, 'marker.txt')), { code: 'ENOENT' });
});

test('background jobs holding pipes respect timeout after the command body exits', async t => {
  const { tools, cwd, shellRuns } = await fixture(t);
  const started = Date.now();
  await assert.rejects(tools.execute('bash', { command: '(sleep 2; printf orphan > background-marker.txt) & printf parent-finished', timeout: .15 }), /超时/);
  assert(Date.now() - started < 3500, 'timeout must return within the bounded termination grace');
  assert.equal(shellRuns[0].status, 'failed');
  await new Promise(r => setTimeout(r, 2100));
  await assert.rejects(readFile(join(cwd, 'background-marker.txt')), { code: 'ENOENT' });
});

test('background service holding pipes is terminated on user cancellation', async t => {
  const controller = new AbortController();
  const { tools } = await fixture(t, { signal: controller.signal });
  const started = Date.now();
  const pending = tools.execute('bash', { command: 'sleep 30 & printf parent-finished' });
  setTimeout(() => controller.abort(), 150);
  await assert.rejects(pending, /停止/);
  assert(Date.now() - started < 3500);
});

test('every API protocol uses all four tools to write, read, edit and test real files', async t => {
  for (const protocol of ['openai', 'responses', 'anthropic', 'gemini']) await t.test(protocol, async t => {
    const { dir, cwd } = await fixture(t), store = await new Store(join(dir, 'runtime')).init(), engine = new Engine(store);
    let round = 0;
    const calls = [
      { name: 'write', args: { path: 'value.txt', content: 'before' } },
      { name: 'read', args: { path: 'value.txt', offset: 1, limit: 20 } },
      { name: 'edit', args: { path: 'value.txt', oldText: 'before', newText: 'after' } },
      { name: 'bash', args: { command: `node -e 'const fs=require("node:fs"); if(fs.readFileSync("value.txt","utf8")!=="after")process.exit(1); console.log("REAL_TEST_PASS")'`, timeout: 5 } }
    ];
    const server = http.createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw), call = calls[round++], text = '已实际测试文件，REAL_TEST_PASS';
      let result;
      if (protocol === 'openai') {
        assert(body.tools.some(t => t.function.name === 'bash'));
        if (!call) assert(body.messages.some(m => m.role === 'tool' && m.content.includes('REAL_TEST_PASS')));
        result = { choices: [{ message: call ? { tool_calls: [{ id: 'c' + round, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] } : { content: text } }] };
      } else if (protocol === 'responses') {
        assert(body.tools.some(t => t.name === 'bash'));
        if (!call) assert(body.input.some(m => m.type === 'function_call_output' && m.output.includes('REAL_TEST_PASS')));
        result = { status: 'completed', output: call ? [{ type: 'function_call', call_id: 'c' + round, name: call.name, arguments: JSON.stringify(call.args) }] : [{ type: 'message', content: [{ type: 'output_text', text }] }] };
      } else if (protocol === 'anthropic') {
        assert(body.tools.some(t => t.name === 'bash'));
        if (!call) assert(body.messages.some(m => m.content.some(c => c.type === 'tool_result' && c.content.includes('REAL_TEST_PASS'))));
        result = { content: call ? [{ type: 'tool_use', id: 'c' + round, name: call.name, input: call.args }] : [{ type: 'text', text }] };
      } else {
        assert(body.tools[0].functionDeclarations.some(t => t.name === 'bash'));
        if (!call) assert(body.contents.some(m => m.parts.some(p => p.functionResponse?.response.result.includes('REAL_TEST_PASS'))));
        result = { candidates: [{ content: { parts: call ? [{ functionCall: { id: 'c' + round, name: call.name, args: call.args } }] : [{ text }] }, finishReason: 'STOP' }] };
      }
      res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(result));
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r)); t.after(() => new Promise(r => { server.close(r); server.closeAllConnections(); }));
    const c = { id: 'api', type: 'api', tested: true, model: 'mock', protocol, baseUrl: `http://127.0.0.1:${server.address().port}` }; store.state.connections.push(c); const e = store.state.employees[2]; e.connectionId = c.id;
    const p = engine.createProject({ name: 'four tools', directory: cwd, goal: 'local test', employeeIds: store.state.employees.map(e => e.id) }); engine.buildPlan(p);
    p.reviewedHash = 'old-review';
    const task = await engine.directWork(p, e, '写入、读取、编辑并测试文件');
    assert.equal(await readFile(join(cwd, 'value.txt'), 'utf8'), 'after'); assert.equal(round, 5); assert.equal(p.usage.calls, 5);
    assert.equal(task.fileOperations[0].shellRuns[0].result.exit_code, 0); assert.equal(p.reviewedHash, undefined); assert.equal(store.activity.size, 0);
    const restored = await new Store(store.dir).init();
    await assert.rejects(new Engine(restored).undoDirect(restored.state.projects[0], task.id), /命令副作用/);
    assert.equal(await readFile(join(cwd, 'value.txt'), 'utf8'), 'after');
  });
});

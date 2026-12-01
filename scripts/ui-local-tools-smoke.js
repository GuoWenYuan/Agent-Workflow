import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { chromium } = process.env.WORKFLOW_PLAYWRIGHT ? await import(pathToFileURL(process.env.WORKFLOW_PLAYWRIGHT).href) : await import('playwright');
const dir = await mkdtemp(join(tmpdir(), 'workflow-ui-tools-')), projectDir = join(dir, 'project'); await mkdir(projectDir);
let toolRounds = 0;
const modelServer = http.createServer(async (req, res) => {
  let raw = ''; for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw); res.setHeader('Content-Type', 'application/json');
  if (!body.tools) return res.end(JSON.stringify({ choices: [{ message: { content: 'CONNECTION_OK' } }] }));
  const hasResult = body.messages.some(m => m.role === 'tool');
  if (body.messages.some(m => m.role === 'user' && m.content.includes('执行 Bash 验证'))) {
    const message = hasResult ? { content: '实际 Bash 测试完成：BASH_UI_OK' } : { tool_calls: [{ id: 'bash', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'printf BASH_UI_OK', timeout: 5 }) } }] };
    return res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }));
  }
  const message = hasResult ? { content: '工具已实际写入 result.txt。未运行命令测试。' } : { content: '先写入指定文件，再报告。', tool_calls: [{ id: 'write', type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: 'result.txt', content: ++toolRounds === 1 ? 'initial update' : 'reworked update' }) } }] };
  res.end(JSON.stringify({ choices: [{ message, finish_reason: hasResult ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }));
});
await new Promise(r => modelServer.listen(0, '127.0.0.1', r));
const child = spawn(process.execPath, ['server/index.js'], { cwd: resolve('.'), env: { ...process.env, WORKFLOW_PORT: '4314', WORKFLOW_DATA_DIR: join(dir, 'runtime') }, windowsHide: true, stdio: 'pipe' });
let browser;
try {
  for (let n = 0; n < 100; n++) { try { if ((await fetch('http://127.0.0.1:4314/api/state')).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); }
  browser = await chromium.launch({ headless: true, ...(process.env.WORKFLOW_BROWSER ? { executablePath: process.env.WORKFLOW_BROWSER } : {}) });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }), errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto('http://127.0.0.1:4314');
  const setup = await page.evaluate(async baseUrl => {
    const token = (await (await fetch('/api/session')).json()).token;
    const post = async (path, data) => { const res = await fetch('/api/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-workflow-token': token }, body: JSON.stringify(data) }); const out = await res.json(); if (!res.ok) throw new Error(out.error); return out; };
    const c = await post('connections', { name: '工具模拟接入', type: 'api', protocol: 'openai', model: 'mock', baseUrl, stream: false });
    await post('connections/test', { id: c.id });
    const state = (await (await fetch('/api/state')).json());
    const e = state.employees.find(e => e.role === '执行工程师'); await post('employees', { ...e, connectionId: c.id });
    return { name: e.name, employeeIds: state.employees.map(e => e.id) };
  }, `http://127.0.0.1:${modelServer.address().port}/v1`);
  await page.reload(); await page.getByRole('button', { name: '＋ 创建项目', exact: true }).click();
  await page.locator('dialog [name=name]').fill('本地工具直接工作验证'); await page.locator('dialog [name=directory]').fill(projectDir); await page.locator('dialog [name=goal]').fill('验证本地写入和撤销');
  await page.locator('dialog button[type=submit]').click();
  await page.getByRole('heading', { name: /本地工具直接工作验证/ }).waitFor();
  await page.getByRole('button', { name: '收起项目侧栏', exact: true }).first().click();
  await page.locator('.composer textarea').fill('@' + setup.name + ' 写入 result.txt'); await page.locator('.composer button[type=submit]').click();
  await page.locator('.timeline').getByText('工具已实际写入 result.txt。未运行命令测试。', { exact: true }).waitFor();
  assert.equal(await readFile(join(projectDir, 'result.txt'), 'utf8'), 'initial update');
  await page.locator('.message.reply [data-panel=tasks]').last().click();
  const task = page.locator('.card.task').filter({ hasText: '直接指派：' });
  await task.getByRole('button', { name: '返工', exact: true }).click(); await page.locator('dialog [name=note]').fill('更新文件'); await page.locator('dialog button[type=submit]').click();
  await page.waitForFunction(() => document.querySelectorAll('.timeline .message.reply').length === 2);
  assert.equal(await readFile(join(projectDir, 'result.txt'), 'utf8'), 'reworked update');
  await task.getByRole('button', { name: '撤销本次更新', exact: true }).click();
  await page.locator('.timeline').getByText(/已撤销.*项文件修改/).waitFor(); await assert.rejects(readFile(join(projectDir, 'result.txt')), { code: 'ENOENT' });
  assert.match(await task.innerText(), /用户已撤销/);
  const state = await page.evaluate(async () => (await (await fetch('/api/state')).json()));
  assert.equal(state.projects[0].approvals[0].status, 'pending'); assert.equal(state.projects[0].status, 'awaiting_start'); assert.equal(state.projects[0].usage.calls, 4);
  await page.getByRole('button', { name: '收起项目侧栏', exact: true }).first().click();
  await page.locator('.composer textarea').fill('@' + setup.name + ' 执行 Bash 验证'); await page.locator('.composer button[type=submit]').click();
  await page.locator('.timeline').getByText('实际 Bash 测试完成：BASH_UI_OK', { exact: true }).waitFor();
  await page.locator('.message.reply [data-panel=tasks]').last().click();
  const shellTask = page.locator('.card.task').filter({ hasText: '执行 Bash 验证' });
  await shellTask.locator('summary').click();
  assert.match(await shellTask.innerText(), /BASH_UI_OK/); assert.match(await shellTask.innerText(), /"exit_code": 0/);
  assert.equal(await shellTask.getByRole('button', { name: '撤销本次更新', exact: true }).count(), 0);
  const afterBash = await page.evaluate(async () => (await (await fetch('/api/state')).json()));
  assert.equal(afterBash.projects[0].usage.calls, 6); assert.equal(afterBash.projects[0].approvals[0].status, 'pending');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await page.setViewportSize({ width: 390, height: 844 }); assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.deepEqual(errors, []); console.log('Local tools UI smoke passed: mention, actual write, rework, undo, real Bash/exit evidence, approval preservation, usage and narrow layout.');
} finally {
  await browser?.close(); child.kill(); await new Promise(r => child.exitCode !== null ? r() : child.once('exit', r));
  await new Promise(r => { modelServer.close(r); modelServer.closeAllConnections(); }); await rm(dir, { recursive: true, force: true });
}

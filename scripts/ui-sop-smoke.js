import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { Store } from '../server/store.js';
import { resultFields } from '../server/blackboard.js';

const { chromium } = await import(pathToFileURL(process.env.WORKFLOW_PLAYWRIGHT).href);
const dir = await mkdtemp(join(tmpdir(), 'workflow-ui-sop-')), cwd = join(dir, 'project'); await mkdir(cwd);
const store = await new Store(join(dir, 'runtime')).init();
const proposal = { kind: 'plan', workflowVersion: 2, summary: 'SOP 浏览器验证', tasks: ['impl', 'review', 'delivery'].map((key, i) => ({ key, name: ['实现文件', '独立检查', '交付成果'][i], goal: '真实文件验证', acceptance: '实际读取核查', employeeId: store.state.employees[i + 2].id, dependencies: i ? [['impl', 'review'][i - 1]] : [] })) };
const model = http.createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const payload = JSON.parse(raw), prompt = payload.messages?.find(x => x.role === 'user')?.content ?? '';
  let content;
  if (prompt.includes('最新用户消息：')) content = JSON.stringify(proposal);
  else if (prompt.startsWith('交付格式协商：')) content = JSON.stringify({ kind: 'contract', fields: resultFields });
  else if (prompt.startsWith('交付格式确认：')) content = JSON.stringify({ kind: 'contract_ack', accepted: true, reason: '格式可接收' });
  else if (payload.tools) {
    const context = JSON.parse(prompt.split('当前任务上下文：')[1].split('\n')[0]);
    const key = context.task.key, hasTool = payload.messages.some(m => m.role === 'tool');
    if (!hasTool && ['impl', 'review'].includes(key)) {
      assert.equal(payload.stream, true);
      const call = { index: 0, id: key, type: 'function', function: { name: key === 'impl' ? 'write' : 'read', arguments: JSON.stringify(key === 'impl' ? { path: 'ui-sop.txt', content: 'UI_SOP_OK' } : { path: 'ui-sop.txt' }) } };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [call] } }] }) + '\n\n');
      res.end('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }) + '\n\n'); return;
    }
    content = JSON.stringify({ taskKey: key, status: 'completed', summary: '真实阶段完成', implementation: '真实文件工具', artifacts: ['ui-sop.txt'], evidence: key === 'delivery' ? ['上游检查报告'] : ['实际工具输出'], issues: [], review: key === 'review' ? 'REVIEW_PASS' : '' });
  } else content = 'CONNECTION_OK';
  res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content } }] }));
});
await new Promise(r => model.listen(0, '127.0.0.1', r));
store.state.connections.push({ id: 'mock', name: '本机模拟服务', type: 'api', protocol: 'openai', model: 'mock', baseUrl: `http://127.0.0.1:${model.address().port}/v1`, tested: true });
store.state.employees.forEach(e => e.connectionId = 'mock'); await store.save();
const reservation = http.createServer(); await new Promise(r => reservation.listen(0, '127.0.0.1', r)); const port = reservation.address().port; await new Promise(r => reservation.close(r));
const child = spawn(process.execPath, ['server/index.js'], { cwd: resolve('.'), env: { ...process.env, WORKFLOW_PORT: String(port), WORKFLOW_DATA_DIR: store.dir }, windowsHide: true, stdio: 'ignore' });
let browser;
try {
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/api/state')).ok) break; } catch {} await new Promise(r => setTimeout(r, 50)); }
  browser = await chromium.launch({ headless: true, ...(process.env.WORKFLOW_BROWSER ? { executablePath: process.env.WORKFLOW_BROWSER } : {}) });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }), errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(base);
  await page.getByRole('button', { name: '＋ 创建项目', exact: true }).click();
  await page.locator('dialog [name=name]').fill('SOP 实际验证'); await page.locator('dialog [name=directory]').fill(cwd); await page.locator('dialog [name=goal]').fill('按序写入、检查、交付文件'); await page.locator('dialog button[type=submit]').click();
  await page.getByRole('heading', { name: /SOP 实际验证/ }).waitFor();
  await page.getByRole('textbox', { name: '消息输入框', exact: true }).fill('确认'); await page.getByRole('textbox', { name: '消息输入框', exact: true }).press('Enter');
  for (let i = 0; i < 100; i++) {
    const state = await (await fetch(base + '/api/state')).json();
    if (state.projects[0]?.status === 'awaiting_acceptance') break;
    if (i === 99) throw new Error('SOP did not reach acceptance: ' + state.projects[0]?.status);
    await new Promise(r => setTimeout(r, 50));
  }
  await page.reload(); await page.locator('.conversation[data-action=project]').first().click();
  await page.getByRole('heading', { name: /SOP 实际验证/ }).waitFor();
  if (!await page.locator('.tabs').count()) await page.locator('[data-action=panel][data-panel=tasks]').first().click();
  assert.equal(await readFile(join(cwd, 'ui-sop.txt'), 'utf8'), 'UI_SOP_OK');
  await page.locator('.tabs [data-action=panel][data-panel=tasks]').click();
  assert.equal(await page.getByText('约定交付格式 · 已确认', { exact: true }).count(), 3);
  await page.locator('[data-action=panel][data-panel=blackboard]').click();
  await page.getByRole('heading', { name: '任务事件', exact: true }).waitFor();
  assert((await page.locator('[data-action=rollbackWorkflow]').count()) >= 7);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
  page.once('dialog', dialog => dialog.accept()); await page.locator('[data-action=rollbackWorkflow]').first().click();
  await page.waitForFunction(() => document.body.textContent.includes('记录回滚后的核查计划待确认'));
  assert.equal(await readFile(join(cwd, 'ui-sop.txt'), 'utf8'), 'UI_SOP_OK'); assert.deepEqual(errors, []);
  console.log('SOP UI smoke passed: real streaming tools, contracts, handoff, blackboard, rollback approval, 390px layout.');
} finally {
  await browser?.close(); if (child.exitCode === null) { child.kill(); await new Promise(r => child.once('exit', r)); }
  await new Promise(r => { model.close(r); model.closeAllConnections(); }); await rm(dir, { recursive: true, force: true });
}

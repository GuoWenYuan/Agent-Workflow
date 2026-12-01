import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import http from 'node:http';

const { chromium } = process.env.WORKFLOW_PLAYWRIGHT ? await import(pathToFileURL(process.env.WORKFLOW_PLAYWRIGHT).href) : await import('playwright');
const dir = await mkdtemp(join(tmpdir(), 'workflow-usage-ui-'));
const child = spawn(process.execPath, ['server/index.js'], { cwd: resolve('.'), env: { ...process.env, WORKFLOW_PORT: '4312', WORKFLOW_DATA_DIR: dir }, windowsHide: true, stdio: 'pipe' });
const modelServer = http.createServer(async (req, res) => {
  let raw = ''; for await (const chunk of req) raw += chunk;
  assert.equal(JSON.parse(raw).stream_options.include_usage, true);
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.write('data: {"choices":[{"delta":{"content":"模拟服务回复"}}]}\n\n');
  res.end('data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20,"total_tokens":120,"prompt_tokens_details":{"cached_tokens":60}}}\n\ndata: [DONE]\n\n');
});
await new Promise(r => modelServer.listen(0, '127.0.0.1', r));
let browser;
try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch('http://127.0.0.1:4312/api/state')).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); }
  browser = await chromium.launch({ headless: true, ...(process.env.WORKFLOW_BROWSER ? { executablePath: process.env.WORKFLOW_BROWSER } : {}) });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto('http://127.0.0.1:4312');
  await page.getByRole('heading', { name: '项目工作台', exact: true }).waitFor();
  await page.getByRole('button', { name: '用量', exact: true }).click();
  await page.getByText('暂无 API 调用记录', { exact: true }).waitFor();
  const token = (await (await fetch('http://127.0.0.1:4312/api/session')).json()).token;
  const post = async (path, data) => {
    const res = await fetch('http://127.0.0.1:4312/api/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workflow-Token': token }, body: JSON.stringify(data) });
    const result = await res.json(); assert.equal(res.status, 200, result.error); return result;
  };
  const c = await post('connections', { name: '模拟统计接入', type: 'api', baseUrl: `http://127.0.0.1:${modelServer.address().port}/v1`, model: 'usage-model' });
  await post('connections/test', { id: c.id });
  const e = c.state.employees[0]; await post('employees', { ...e, connectionId: c.id });
  await post('employee/message', { employeeId: e.id, text: '模拟用量测试' });
  await page.getByRole('heading', { name: '模型用量', exact: true }).waitFor();
  await page.locator('.usage-metrics').first().getByText('240', { exact: true }).waitFor();
  assert.equal(await page.locator('.usage-metrics').first().getByText('60.0%', { exact: true }).count(), 1);
  assert.equal(await page.locator('.usage-table').last().locator('tbody tr').count(), 2);
  const copy = await post('connections/copy', { id: c.id });
  await page.locator('[data-usage-filter=connection] option').filter({ hasText: '副本' }).waitFor({ state: 'attached' });
  await page.locator('[data-usage-filter=connection]').selectOption(copy.id);
  await page.getByText('暂无 API 调用记录', { exact: true }).waitFor();
  await page.locator('[data-usage-filter=connection]').selectOption(c.id);
  await page.locator('[data-usage-filter=model]').selectOption('usage-model');
  await page.locator('[data-usage-filter=period]').selectOption('today');
  assert.equal(await page.locator('.usage-table').last().locator('tbody tr').count(), 2);
  await mkdir('.product-review/screenshots', { recursive: true });
  await page.screenshot({ path: '.product-review/screenshots/model-usage.png', fullPage: true });
  await page.reload();
  await page.getByRole('button', { name: '接入', exact: true }).click();
  const card = page.locator('.card').filter({ has: page.getByRole('heading', { name: '模拟统计接入', exact: true }) });
  await card.getByText(/累计调用 2/).waitFor();
  await card.getByRole('button', { name: '查看用量', exact: true }).click();
  assert.equal(await page.locator('[data-usage-filter=connection]').inputValue(), c.id);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await page.screenshot({ path: '.product-review/screenshots/model-usage-mobile.png', fullPage: true });
  assert.deepEqual(errors, []);
  console.log('Usage UI smoke passed: actual mock response counters, test/chat coverage, weighted cache rate, connection/model/time filters, independent copied configuration, refresh and mobile layout.');
} finally {
  await browser?.close(); child.kill();
  await new Promise(r => { modelServer.close(r); modelServer.closeAllConnections(); });
  await new Promise(r => setTimeout(r, 500)); await rm(dir, { recursive: true, force: true });
}

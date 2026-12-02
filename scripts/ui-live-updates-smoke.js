import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';

const { chromium } = process.env.WORKFLOW_PLAYWRIGHT ? await import(pathToFileURL(process.env.WORKFLOW_PLAYWRIGHT).href) : await import('playwright');
const dir = await mkdtemp(join(tmpdir(), 'workflow-ui-live-'));
const store = await new Store(dir).init(), engine = new Engine(store);
const project = engine.createProject({ name: '状态更新验证', directory: dir, goal: '保留阅读位置', employeeIds: store.state.employees.map(e => e.id) });
engine.buildPlan(project);
for (let i = 0; i < 60; i++) engine.message(project, '用户', `历史消息 ${i}`);
await store.save();
const child = spawn(process.execPath, ['server/index.js'], { cwd: resolve('.'), env: { ...process.env, WORKFLOW_PORT: '4316', WORKFLOW_DATA_DIR: dir }, windowsHide: true, stdio: 'pipe' });
let browser;
try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch('http://127.0.0.1:4316/api/state')).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); }
  browser = await chromium.launch({ headless: true, ...(process.env.WORKFLOW_BROWSER ? { executablePath: process.env.WORKFLOW_BROWSER } : {}) });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage(), errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => {
    window.EventSource = class { constructor() { window.liveEvents = this; } };
    window.focusCalls = [];
    const focus = HTMLElement.prototype.focus;
    HTMLElement.prototype.focus = function (options) { window.focusCalls.push(options ?? null); return focus.call(this, options); };
  });
  await page.goto('http://127.0.0.1:4316');
  await page.locator('.timeline .message').last().waitFor();
  await page.getByRole('button', { name: '展开项目侧栏', exact: true }).click();
  await page.locator('.project-overview summary').click();
  await page.locator('.composer textarea').fill('保留输入选区');
  await page.evaluate(() => {
    document.querySelector('.composer textarea').setSelectionRange(1, 4);
    document.querySelector('.timeline').scrollTop = 150;
    document.querySelector('.panel-content').scrollTop = 120;
    window.focusCalls = [];
  });
  const emit = async () => page.evaluate(async () => {
    const state = await (await fetch('/api/state')).json();
    window.liveEvents.onmessage({ data: JSON.stringify(state) });
  });
  await emit();
  assert.deepEqual(await page.evaluate(() => ({
    top: document.querySelector('.timeline').scrollTop, panel: document.querySelector('.panel-content').scrollTop,
    open: document.querySelector('.project-overview').open, value: document.querySelector('.composer textarea').value,
    start: document.querySelector('.composer textarea').selectionStart, end: document.querySelector('.composer textarea').selectionEnd,
    calls: window.focusCalls
  })), { top: 150, panel: 120, open: true, value: '保留输入选区', start: 1, end: 4, calls: [{ preventScroll: true }] });
  await page.locator('#conversationSearch').fill('状态');
  await page.evaluate(() => { document.querySelector('#conversationSearch').setSelectionRange(1, 1); window.focusCalls = []; });
  await emit();
  assert.equal(await page.evaluate(() => document.activeElement.id), 'conversationSearch');
  assert.equal(await page.locator('#conversationSearch').evaluate(e => e.selectionStart), 1);
  // Simulate a background document and verify the event never requests focus.
  await page.evaluate(() => { Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false }); window.focusCalls = []; });
  await emit();
  assert.deepEqual(await page.evaluate(() => window.focusCalls), []);
  await page.evaluate(() => { delete document.hasFocus; document.querySelector('.timeline').scrollTop = document.querySelector('.timeline').scrollHeight; });
  await emit();
  assert(await page.locator('.timeline').evaluate(e => e.scrollHeight - e.clientHeight - e.scrollTop < 2));
  await page.getByRole('button', { name: '通讯录', exact: true }).click();
  await page.setViewportSize({ width: 800, height: 350 });
  await page.evaluate(() => { document.querySelector('.main').scrollTop = 100; window.focusCalls = []; });
  assert.equal(await page.locator('.main').evaluate(e => e.scrollTop), 100);
  await emit();
  assert.equal(await page.locator('.main').evaluate(e => e.scrollTop), 100);
  assert.deepEqual(await page.evaluate(() => window.focusCalls), []);
  assert.deepEqual(errors, []);
  console.log('Live update UI smoke passed: reading position, panel scroll, expanded details, draft/selection, search focus, background no-focus and bottom following.');
} finally {
  await browser?.close(); child.kill(); await new Promise(r => child.exitCode !== null ? r() : child.once('exit', r));
  await rm(dir, { recursive: true, force: true });
}

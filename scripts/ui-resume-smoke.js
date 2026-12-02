import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
const { chromium } = await import(pathToFileURL(process.env.WORKFLOW_PLAYWRIGHT).href);
const dir = await mkdtemp(join(tmpdir(), 'workflow-ui-resume-')), cwd = join(dir, 'project'); await mkdir(cwd);
const store = await new Store(join(dir, 'runtime')).init(), engine = new Engine(store);
let calls = 0, child, browser;
const model = http.createServer(async (req, res) => { for await (const chunk of req) {} calls++; await new Promise(r => setTimeout(r, 250)); res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { content: '已核对记录，继续完成原任务。' } }] })); });
try {
  await new Promise(r => model.listen(0, '127.0.0.1', r));
  store.state.connections.push({ id: 'mock', type: 'api', tested: true, model: 'mock', protocol: 'openai', baseUrl: `http://127.0.0.1:${model.address().port}/v1`, stream: true });
  for (const e of store.state.employees) e.connectionId = 'mock';
  const p = engine.createProject({ name: '恢复按钮验证', directory: cwd, goal: '验证', employeeIds: store.state.employees.map(e => e.id) }); engine.buildPlan(p);
  engine.invokeProvider = async () => { throw new Error('模拟中断'); };
  for (const goal of ['待恢复任务甲', '待恢复任务乙']) await assert.rejects(engine.directWork(p, store.state.employees[2], goal));
  const tasks = p.tasks.filter(t => t.direct); tasks[1].status = 'running'; await store.save();
  const reservation = http.createServer(); await new Promise(r => reservation.listen(0, '127.0.0.1', r)); const port = reservation.address().port; await new Promise(r => reservation.close(r));
  child = spawn(process.execPath, ['server/index.js'], { cwd: process.cwd(), env: { ...process.env, WORKFLOW_PORT: String(port), WORKFLOW_DATA_DIR: store.dir }, windowsHide: true, stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/api/session')).ok) break; } catch {} await new Promise(r => setTimeout(r, 20)); }
  browser = await chromium.launch({ headless: true, executablePath: process.env.WORKFLOW_BROWSER });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } }), errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(base);
  const banner = page.locator('[aria-label="待恢复任务"]'); await banner.waitFor(); assert.equal(await banner.locator('button').count(), 2);
  await banner.locator(`[data-id="${tasks[1].id}"]`).dblclick();
  for (let i=0;i<100;i++){const s=await(await fetch(base+'/api/state')).json();if(s.projects[0].tasks.find(t=>t.id===tasks[1].id).status==='done'&&!s.activity.length)break;if(i===99)throw new Error('Task did not finish');await new Promise(r=>setTimeout(r,30));}
  let state = await (await fetch(base + '/api/state')).json(); assert.equal(state.projects[0].tasks.find(t => t.id === tasks[1].id).status, 'done'); assert.equal(calls, 1);
  assert.equal(state.projects[0].tasks.find(t => t.id === tasks[0].id).status, 'blocked');
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await page.locator('[data-action=panel][data-panel=tasks]').first().click();
  const cardButton = page.locator(`.panel [data-op=resume][data-id="${tasks[0].id}"]`); await cardButton.waitFor(); await cardButton.click();
  for(let i=0;i<100;i++){const s=await(await fetch(base+'/api/state')).json();if(s.projects[0].tasks.filter(t=>t.direct).every(t=>t.status==='done')&&!s.activity.length)break;if(i===99)throw new Error('Tasks did not finish');await new Promise(r=>setTimeout(r,30));}
  state = await (await fetch(base + '/api/state')).json(); assert(tasks.every(t => state.projects[0].tasks.find(x => x.id === t.id).status === 'done')); assert.equal(calls, 2); assert.deepEqual(errors, []);
  console.log('Recovery UI smoke passed: restart, exact task selection, double click protection, task card, 390px layout.');
} finally {
  await browser?.close(); if (child && child.exitCode === null) { child.kill(); await new Promise(r => child.once('exit', r)); }
  await new Promise(r => { model.close(r); model.closeAllConnections(); }); await rm(dir, { recursive: true, force: true });
}

import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

// Playwright is an optional development tool, not an application dependency.
const { chromium } = process.env.WORKFLOW_PLAYWRIGHT
  ? await import(pathToFileURL(process.env.WORKFLOW_PLAYWRIGHT).href)
  : await import('playwright');
const dir = await mkdtemp(join(tmpdir(), 'workflow-ui-'));
const child = spawn(process.execPath, ['server/index.js'], { cwd: resolve('.'), env: { ...process.env, WORKFLOW_PORT: '4311', WORKFLOW_DATA_DIR: dir }, windowsHide: true, stdio: 'pipe' });
let browser;
try {
  for (let n=0;n<100;n++) { try { const r=await fetch('http://127.0.0.1:4311/api/state'); if(r.ok) break; } catch{} await new Promise(r=>setTimeout(r,100)); }
  browser = await chromium.launch({ headless: true, ...(process.env.WORKFLOW_BROWSER ? { executablePath: process.env.WORKFLOW_BROWSER } : {}) });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:4311');
  await page.getByRole('heading',{name:'项目工作台'}).waitFor();
  assert.equal(await page.locator('.conversation[data-action=staff]').count(),5);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth > window.innerWidth),false);
  await page.getByRole('button',{name:'＋ 创建项目',exact:true}).click();
  await page.locator('[name=name]').fill('背包模块 · 界面验收');
  await page.locator('[name=directory]').fill(resolve('.'));
  await page.locator('[name=goal]').fill('支持物品堆叠与装备穿戴；实现方式需汇报，提交须审批。');
  await page.getByRole('button',{name:'保存',exact:true}).click();
  await page.getByRole('heading',{name:/背包模块 · 界面验收/}).waitFor();
  for(let i=0;i<5;i++) {
    const approve=page.locator('[data-action=approve][data-op=approve]');
    await approve.first().waitFor();
    await approve.first().click();
    await page.locator('dialog [name=note]').fill('演示流程验收，未授权真实代码提交');
    await page.locator('dialog button[type=submit]').click();
    await page.waitForTimeout(900);
  }
  await page.getByRole('heading',{name:/背包模块 · 界面验收/}).waitFor();
  await page.locator('.tabs [data-action=panel][data-panel=tasks]').click();
  assert.equal(await page.locator('.group-info .compact-member').count(),6);
  assert.equal(await page.locator('.approval-shortcuts').count(),1);
  assert.equal(await page.locator('.card.task').count(),5);
  await mkdir('.product-review/screenshots',{recursive:true});
  await page.screenshot({path:'.product-review/screenshots/workspace.png',fullPage:true});
  await page.getByRole('button',{name:'收起项目侧栏',exact:true}).first().click();
  assert.equal(await page.locator('.panel').count(),0);
  await page.getByRole('button',{name:'群成员',exact:true}).click();
  assert.equal(await page.locator('.member').count(),5);
  await page.locator('.member [data-action=mentionEmployee]').first().click();
  assert((await page.getByRole('textbox',{name:'消息输入框',exact:true}).inputValue()).startsWith('@'));
  await page.getByRole('textbox',{name:'消息输入框',exact:true}).fill('保留草稿');
  await page.locator('[data-action=navigate][data-view=employees]').click();
  await page.locator('[data-action=navigate][data-view=projects]').click();
  assert.equal(await page.getByRole('textbox',{name:'消息输入框',exact:true}).inputValue(),'保留草稿');
  await page.getByRole('textbox',{name:'搜索会话',exact:true}).fill('不存在的项目');
  assert.equal(await page.locator('.conversation').count(),0);
  await page.getByRole('textbox',{name:'搜索会话',exact:true}).fill('背包');
  assert.equal(await page.locator('.conversation[data-action=project]').count(),1);
  await page.getByRole('textbox',{name:'搜索会话',exact:true}).fill('');
  await page.getByRole('textbox',{name:'消息输入框',exact:true}).fill('验证实现方向');
  await page.getByRole('textbox',{name:'消息输入框',exact:true}).press('Shift+Enter');
  assert((await page.getByRole('textbox',{name:'消息输入框',exact:true}).inputValue()).includes('\n'));
  await page.getByRole('textbox',{name:'消息输入框',exact:true}).press('Enter');
  await page.waitForTimeout(600);
  assert.equal(await page.getByRole('textbox',{name:'消息输入框',exact:true}).inputValue(),'');
  assert(await page.locator('.message.own .bubble').count()>0);
  await page.locator('.conversation[data-action=staff]').first().click();
  await page.getByRole('textbox',{name:'消息输入框',exact:true}).fill('请给一个实现建议');
  await page.getByRole('textbox',{name:'消息输入框',exact:true}).press('Enter');
  await page.waitForTimeout(600);
  assert.equal(await page.locator('.staff-chat .message').count(),2);
  const chatState=await(await fetch('http://127.0.0.1:4311/api/state')).json();
  assert.equal(Object.values(chatState.employeeChats).flat().length,2);
  await page.locator('.conversation[data-action=project]').first().click();
  await page.screenshot({path:'.product-review/screenshots/reference-layout.png',fullPage:true});
  await page.locator('[data-action=navigate][data-view=connections]').click();
  await page.getByRole('heading',{name:'接入中心',exact:true}).waitFor();
  await page.locator('[data-action=initPackage]').click();
  assert((await page.locator('#packageText').inputValue()).includes('connection'));
  await page.locator('[data-action=close]').click();
  await page.locator('[data-action=editConnection]').click();
  await page.locator('#connectionType').selectOption('harness');
  assert(await page.locator('#harnessFields').isVisible());
  assert(!await page.locator('#apiFields').isVisible());
  await page.locator('[data-action=close]').click();
  await page.setViewportSize({width:390,height:844});
  await page.locator('[data-action=navigate][data-view=projects]').click();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth > window.innerWidth),false);
  const unauthorized=await fetch('http://127.0.0.1:4311/api/projects',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
  assert.equal(unauthorized.status,403);
  assert.deepEqual(errors,[]);
  console.log('UI smoke passed: create project, five approval gates, task cards, initialization package, connection form, mobile layout and request authentication.');
} finally {
  await browser?.close(); child.kill(); await new Promise(r=>setTimeout(r,500)); await rm(dir,{recursive:true,force:true});
}

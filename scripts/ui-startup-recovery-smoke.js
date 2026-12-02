import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
const {chromium}=await import(pathToFileURL(process.env.WORKFLOW_PLAYWRIGHT).href);
const dir=await mkdtemp(join(tmpdir(),'workflow-startup-ui-'));let child,browser;
try {
 const store=await new Store(dir).init(),engine=new Engine(store);
 const p=engine.createProject({name:'启动恢复专项',directory:dir,goal:'test',employeeIds:store.state.employees.map(e=>e.id)});
 p.status='blocked';const a=engine.approval(p,'plan','具体计划','七项计划保持原版本',{plan:{id:'exact'},execution:{status:'failed',error:'测试启动失败'}});a.status='approved';a.result='计划已批准，启动执行失败：测试启动失败';await store.save();
 const reservation=http.createServer();await new Promise(r=>reservation.listen(0,'127.0.0.1',r));const port=reservation.address().port;await new Promise(r=>reservation.close(r));
 child=spawn(process.execPath,['server/index.js'],{cwd:process.cwd(),env:{...process.env,WORKFLOW_DATA_DIR:dir,WORKFLOW_PORT:String(port)},stdio:'ignore',windowsHide:true});
 const base='http://127.0.0.1:'+port;for(let i=0;i<100;i++){try{if((await fetch(base+'/api/state')).ok)break}catch{}await new Promise(r=>setTimeout(r,30));}
 browser=await chromium.launch({headless:true,executablePath:process.env.WORKFLOW_BROWSER});const page=await browser.newPage({viewport:{width:1440,height:900}}),errors=[];page.on('pageerror',e=>errors.push(e.message));await page.goto(base);
 await page.locator('[data-action="project"][data-id="'+p.id+'"]').first().click();await page.locator('[data-action="panel"][data-panel="approvals"]').first().click();
 const card=page.locator('.approval').filter({hasText:'具体计划'});await card.waitFor();assert.match(await card.innerText(),/已批准/);assert.match(await card.innerText(),/启动失败，可继续/);assert.equal(await card.locator('[data-action="approve"]').count(),0);
 assert.equal(await page.locator('.recovery-banner [data-op="resume"]').count(),1);await page.setViewportSize({width:390,height:844});assert.equal(errors.length,0);console.log('Startup recovery UI smoke passed: approved decision, separate failure, resume entry, narrow viewport.');
}finally{await browser?.close();if(child){child.kill();await new Promise(r=>child.once('exit',r));}await rm(dir,{recursive:true,force:true,maxRetries:3});}

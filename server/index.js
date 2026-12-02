import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { resolve, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { Store, id } from './store.js';
import { Engine } from './engine.js';
import { isResumeRequest } from './planning.js';
import { validateConnection, listModels, apiPresets } from './providers.js';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const port = Number(process.env.WORKFLOW_PORT || 4310);
const store = await new Store(process.env.WORKFLOW_DATA_DIR || join(root, '.workflow')).init();
const clients = new Set(), token = randomBytes(24).toString('hex');
const engine = new Engine(store, state => { for (const res of clients) res.write(`data: ${JSON.stringify(state)}\n\n`); });
const json = (res, status, data) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); };
async function body(req) {
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > 1_000_000) throw new Error('请求内容过大'); }
  return raw ? JSON.parse(raw) : {};
}
const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'");
  const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!allowedHosts.includes(req.headers.host)) return json(res, 403, { error: '仅接受本机访问' });
  if (req.headers.origin && ![`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(req.headers.origin)) return json(res, 403, { error: '跨站请求被拒绝' });
  try {
    const path = new URL(req.url, `http://127.0.0.1:${port}`).pathname;
    if (path === '/api/session' && req.method === 'GET') return json(res, 200, { token });
    if (path.startsWith('/api/') && !['GET', 'HEAD'].includes(req.method) && req.headers['x-workflow-token'] !== token) return json(res, 403, { error: '请刷新工作台后重试' });
    if (path === '/api/state' && req.method === 'GET') return json(res, 200, store.publicState());
    if (path === '/api/connections/presets' && req.method === 'GET') return json(res, 200, apiPresets);
    if (path === '/api/events' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' }); clients.add(res);
      res.write(`data: ${JSON.stringify(store.publicState())}\n\n`);
      const beat = setInterval(() => res.write(': heartbeat\n\n'), 20000);
      req.on('close', () => { clients.delete(res); clearInterval(beat); }); return;
    }
    if (req.method === 'POST' && path.startsWith('/api/')) {
      const data = await body(req); let result = {};
      if (path === '/api/connections') {
        const c = validateConnection(data); c.id = data.id || id(); c.tested = false; c.createdAt = Date.now();
        if ([...store.activity.values()].some(a => store.state.employees.find(e => e.id === a.employeeId)?.connectionId === c.id)) throw new Error('该接入正在使用，请等待调用完成后修改');
        store.state.connections = store.state.connections.filter(old => old.id !== c.id); store.state.connections.push(c);
        if (data.clearKey === true || c.type !== 'api') delete store.secrets[c.id];
        else if (data.apiKey) store.secrets[c.id] = String(data.apiKey).trim();
        result = { id: c.id };
      } else if (path === '/api/connections/models') {
        const key = data.clearKey ? '' : String(data.apiKey || store.secrets[data.id] || '');
        try { result = { models: await listModels(data, key, { timeoutMs: 15000 }) }; }
        catch (error) { throw new Error(key ? error.message.split(key).join('[密钥已隐藏]') : error.message); }
      } else if (path === '/api/connections/copy') {
        const old = store.state.connections.find(c => c.id === data.id);
        if (!old) throw new Error('请选择可复制的接入');
        const c = { ...old, id: id(), name: `${old.name} · 副本`, tested: false, createdAt: Date.now() };
        delete c.testReport; delete c.testedAt;
        store.state.connections.push(c);
        if (store.secrets[old.id]) store.secrets[c.id] = store.secrets[old.id];
        result = { id: c.id };
      } else if (path === '/api/connections/delete') {
        if (data.confirmed !== true) throw new Error('删除接入需要确认');
        if (store.state.employees.some(e => e.connectionId === data.id)) throw new Error('请先为引用此配置的员工更换接入');
        if (!store.state.connections.some(c => c.id === data.id)) throw new Error('请选择可删除的接入');
        store.state.connections = store.state.connections.filter(c => c.id !== data.id); delete store.secrets[data.id];
      } else if (path === '/api/connections/test') {
        const c = store.state.connections.find(c => c.id === data.id); if (!c) throw new Error('请选择接入');
        if ([...store.activity.values()].some(a => store.state.employees.find(e => e.id === a.employeeId)?.connectionId === c.id)) throw new Error('该接入正在使用，请等待调用完成后测试');
        c.tested = false; delete c.testReport; await engine.save();
        const output = await engine.invokeProvider(c, '这是用户批准的接入测试。只输出 CONNECTION_OK；不要修改文件，不要执行提交。', { kind: 'test', cwd: root, timeoutMs: 30000 });
        c.tested = true; c.testReport = store.redact(output).slice(0, 4000); c.testedAt = Date.now();
      } else if (path === '/api/employees') {
        if (!String(data.name ?? '').trim() || !String(data.role ?? '').trim()) throw new Error('请填写名称和角色');
        if (!store.state.connections.some(c => c.id === data.connectionId)) throw new Error('接入不存在');
        const existing = store.state.employees.find(e => e.id === data.id);
        if (existing && (store.activity.has(existing.id) || store.state.projects.some(p => p.tasks.some(t => t.employeeId === existing.id && t.status === 'running')))) throw new Error('员工执行中，先暂停再修改配置');
        const e = { id: existing?.id ?? id(), name: String(data.name), role: String(data.role), connectionId: data.connectionId, instructions: String(data.instructions ?? ''), maxConcurrent: 1, knowledge: existing?.knowledge ?? [] };
        store.state.employees = store.state.employees.filter(old => old.id !== e.id); store.state.employees.push(e); result = { id: e.id };
      } else if (path === '/api/employees/delete') {
        await engine.deleteEmployee(data.id, data.confirmed);
      } else if (path === '/api/presets') {
        if (!String(data.name ?? '').trim() || !Array.isArray(data.employeeIds)) throw new Error('预设格式错误');
        store.state.presets.push({ id: id(), name: String(data.name), employeeIds: data.employeeIds });
      } else if (path === '/api/projects') {
        const p = engine.createProject(data); engine.buildPlan(p); result = { id: p.id };
        const manager = engine.employee(p, '产品经理');
        if (store.state.connections.some(c => c.id === manager.connectionId && c.tested)) {
          try { await engine.managerMessage(p, p.goal); }
          catch { engine.message(p, '产品经理', '自动规划未成功，当前模板不是模型计划。请检查接入后，在群内发送需求重新规划。'); }
        } else engine.message(p, '产品经理', '请先配置并测试产品经理接入，再在群内发送需求生成可确认的任务计划。');
      }
      else if (path === '/api/approve') await engine.decide(data.projectId, data.approvalId, data.action, data.note);
      else if (path === '/api/project/action') {
        const p = engine.project(data.projectId);
        if (data.action === 'pause') await engine.pause(p);
        else if (data.action === 'cancel') await engine.pause(p, true);
        else if (data.action === 'resume') await engine.resume(p, undefined, data.taskId);
        else if (data.action === 'clear') await engine.clearProject(p.id, data.confirmed);
        else if (data.action === 'deleteTask') await engine.deleteTask(p.id, data.taskId, data.confirmed);
        else if (data.action === 'deleteApproval') await engine.deleteApproval(p.id, data.approvalId, data.confirmed);
        else if (data.action === 'submit') await engine.prepareSubmission(p);
        else if (data.action === 'rework') await engine.rework(p, data.taskId, data.note || '');
        else if (data.action === 'undo') await engine.undoDirect(p, data.taskId);
        else if (data.action === 'change') await engine.change(p, String(data.note ?? ''));
        else if (data.action === 'saveTemplate') {
          store.state.presets.push({ id: id(), name: `${p.name} · 团队与流程`, employeeIds: p.employeeIds, workflow: p.tasks.map(t => ({ name: t.name, role: t.role, method: t.method })) });
        } else if (data.action === 'memory') {
          if (!String(data.note ?? '').trim() || !store.state.employees.some(e => e.id === data.employeeId)) throw new Error('请选择员工并填写经过核实的候选经验');
          engine.approval(p, 'memory', '长期经验待审批', String(data.note), { employeeId: data.employeeId });
        } else throw new Error('未知项目操作');
      } else if (path === '/api/project/delete') {
        await engine.deleteProject(data.projectId, data.confirmed);
      } else if (path === '/api/employee/message') {
        const e = store.state.employees.find(e => e.id === data.employeeId);
        const text = String(data.text ?? '').trim();
        if (!e || !text) throw new Error('请选择员工并填写消息');
        const c = engine.connection(e);
        if (store.activity.has(e.id)) throw new Error('员工正在工作，请等待本次调用完成');
        if (c.type === 'harness') throw new Error('命令 Harness 请在绑定工作区的项目群聊中使用；员工单聊当前支持 API 接入。');
        const messages = store.state.employeeChats[e.id] ??= [];
        messages.push({ id: id(), actor: '你', text: store.redact(text), type: 'user', at: Date.now() });
        await engine.save();
        const output = await engine.invoke(e, c, `员工：${e.name}，角色：${e.role}\n规范：${e.instructions}\n最近对话：${JSON.stringify(messages.slice(-12))}\n只进行讨论和提供建议，不操作项目文件或执行提交。`, { cwd: root, timeoutMs: 120000 });
        messages.push({ id: id(), actor: e.name, text: store.redact(output), type: 'reply', at: Date.now() });
      } else if (path === '/api/message') {
        const p = engine.project(data.projectId), text = String(data.text ?? '').trim();
        if (!text) throw new Error('消息不能为空'); engine.message(p, '你', text, 'user');
        const mentioned = store.state.employees.filter(e => p.employeeIds.includes(e.id)).sort((a, b) => b.name.length - a.name.length).find(e => {
          const start = text.indexOf('@' + e.name);
          return start >= 0 && (!text[start + e.name.length + 1] || /[\s，。,:：!?！？]/.test(text[start + e.name.length + 1]));
        });
        const e = mentioned ?? engine.employee(p, '产品经理');
        if (isResumeRequest(text)) {
          await engine.resume(p, mentioned && e.role !== '产品经理' ? e.id : undefined);
        } else {
          engine.connection(e);
          if (store.activity.has(e.id)) throw new Error('员工正在工作，请等待本次调用完成');
          if (mentioned && e.role !== '产品经理') {
            await engine.directWork(p, e, text);
          } else {
            await engine.managerMessage(p, text.replace(/^@\S+\s+/, ''));
          }
        }
      } else if (path === '/api/workflow/rollback') {
        await engine.rollbackWorkflow(engine.project(data.projectId), data.revisionId);
      } else if (path === '/api/task') {
        const p = engine.project(data.projectId); if (engine.active.has(p.id)) throw new Error('先暂停并等待执行停止，再修改任务');
        const t = p.tasks.find(t => t.id === data.taskId); if (!t) throw new Error('任务不存在');
        if (data.employeeId) {
          const e = store.state.employees.find(e => e.id === data.employeeId);
          if (!e || e.role !== t.role) throw new Error('负责人需为同角色员工');
          if (!p.employeeIds.includes(e.id)) p.employeeIds.push(e.id);
          t.employeeId = e.id; t.employeeName = e.name; t.stage = '';
        }
        if (data.method) t.method = String(data.method);
        if (data.reset) t.status = 'pending';
        const affected = new Set([t.id]);
        let changed = true;
        while (changed) { changed = false; for (const x of p.tasks) if (!affected.has(x.id) && x.dependencies.some(d => affected.has(d))) { affected.add(x.id); changed = true; } }
        for (const x of p.tasks) if (affected.has(x.id) && x.id !== t.id) x.status = 'pending';
        for (const a of p.approvals) if (['pending', 'deferred'].includes(a.status)) a.status = 'superseded';
        p.status = 'paused'; engine.message(p, '产品经理', `${t.name} 已调整；新方案需确认后继续。`);
      } else if (path === '/api/knowledge') {
        const p = engine.project(data.projectId); if (!String(data.text ?? '').trim()) throw new Error('知识不能为空');
        p.knowledge.push({ id: id(), text: String(data.text), scope: 'project', at: Date.now() }); engine.message(p, '产品经理', '项目共享知识已更新。');
      } else if (path === '/api/settings') {
        for (const key of ['executionMinutes', 'idleMinutes', 'retries', 'reviewRounds', 'reportSeconds']) {
          const value = Number(data[key]); if (!Number.isFinite(value) || value < 1 || value > 100000) throw new Error('模板参数必须为正数'); store.state.settings[key] = value;
        }
      } else if (path === '/api/project/limits') {
        const p = engine.project(data.projectId); const limit = data.calls === '' || data.calls === null ? null : Number(data.calls);
        if (limit !== null && (!Number.isFinite(limit) || limit < 1)) throw new Error('调用限制必须为正数或无限制'); p.limits.calls = limit;
      } else throw new Error('接口不存在');
      await engine.save(); return json(res, 200, { ...result, state: store.publicState() });
    }
    if (req.method !== 'GET') return json(res, 404, { error: '接口不存在' });
    const files = { '/': 'index.html', '/app.js': 'app.js', '/live-view.js': 'live-view.js', '/style.css': 'style.css' };
    if (path === '/usage.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(await readFile(join(root, 'server', 'usage.js')));
    }
    if (!files[path]) return json(res, 404, { error: '页面不存在' });
    const file = join(root, 'public', files[path]); await stat(file);
    res.writeHead(200, { 'Content-Type': { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' }[extname(file)], 'Cache-Control': 'no-cache' }); res.end(await readFile(file));
  } catch (e) { if (!res.headersSent) json(res, 400, { error: store.redact(e.message) }); else res.end(); }
});
server.listen(port, '127.0.0.1', () => console.log(`Agent-Workflow: http://127.0.0.1:${port}\nData directory: ${store.dir}\nClosing browser keeps server running. Stop server with Ctrl+C.`));
async function shutdown() {
  for (const activity of store.activity.values()) activity.controller.abort();
  for (const p of store.state.projects) if (engine.active.has(p.id)) await engine.pause(p);
  await store.save(); for (const res of clients) res.end(); server.close(); setTimeout(() => process.exit(0), 1200).unref();
}
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);

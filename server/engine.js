import { id } from './store.js';
import { callProvider } from './providers.js';
import { normalizeUsage, summarizeUsage } from './usage.js';
import { prepareWorkspace, snapshot, submitApproved } from './git.js';
import { createLocalTools } from './local-tools.js';
import { join } from 'node:path';

export class Engine {
  constructor(store, broadcast = () => {}) { this.store = store; this.broadcast = broadcast; this.active = new Map(); this.directActive = new Set(); }
  project(pid) { const p = this.store.state.projects.find(p => p.id === pid); if (!p) throw new Error('项目不存在'); return p; }
  async save() { await this.store.save(); this.broadcast(this.store.publicState()); }
  message(p, actor, text, type = 'event', taskId) {
    p.messages.push({ id: id(), actor, text: this.store.redact(text), type, taskId, at: Date.now() });
  }
  approval(p, kind, title, body, extra = {}) {
    const a = { id: id(), kind, title, body, status: 'pending', at: Date.now(), ...extra };
    p.approvals.push(a); this.message(p, '产品经理', title + '\n' + body, 'decision'); return a;
  }
  employee(p, role) { return this.store.state.employees.find(e => p.employeeIds.includes(e.id) && e.role === role); }
  connection(e) {
    if (!e) throw new Error('员工不存在，请重新分配负责人');
    if (!e.connectionId) throw new Error(`${e.name} 还未配置接入，请先在接入中心添加并测试`);
    const c = this.store.state.connections.find(c => c.id === e.connectionId);
    if (!c) throw new Error(`${e.name} 的接入配置不存在，请重新选择`);
    if (!c.tested) throw new Error(`${e.name} 的接入未测试通过`);
    return c;
  }
  async invokeProvider(connection, prompt, options = {}) {
    if (connection.type === 'api' && options.tools && !options.payload) {
      return callProvider(connection, this.store.secrets[connection.id], prompt, { ...options, request: (payload, suffix) => this.invokeProvider(connection, prompt, { ...options, tools: undefined, payload, suffix }) });
    }
    if (options.payload && options.projectId) {
      const p = this.project(options.projectId);
      if (p.limits.calls !== null && p.usage.calls >= p.limits.calls) throw new Error('调用预算已达到上限，当前成果已保存');
      p.usage.calls++;
    }
    if (connection.type !== 'api') return callProvider(connection, this.store.secrets[connection.id], prompt, options);
    const record = { id: id(), connectionId: connection.id, connectionName: this.store.redact(connection.name ?? ''), model: this.store.redact(connection.model ?? ''), protocol: connection.protocol ?? 'openai', employeeId: options.employeeId ?? null, projectId: options.projectId ?? null, taskId: options.taskId ?? null, kind: options.kind ?? 'chat', startedAt: Date.now(), finishedAt: null, durationMs: null, status: 'running', ...normalizeUsage(connection.protocol) };
    this.store.state.modelUsage ??= [];
    this.store.state.modelUsage.push(record);
    const raw = {};
    await this.save();
    try {
      const output = await callProvider(connection, this.store.secrets[connection.id], prompt, { ...options, onUsage: usage => {
        if (usage && typeof usage === 'object') {
          for (const [field, value] of Object.entries(usage)) {
            if (value && typeof value === 'object' && !Array.isArray(value)) raw[field] = { ...raw[field], ...value };
            else if (value !== null && value !== undefined) raw[field] = value;
          }
          Object.assign(record, normalizeUsage(record.protocol, raw));
        }
        options.onUsage?.(usage);
      } });
      record.status = options.signal?.aborted ? 'cancelled' : 'succeeded';
      return output;
    } catch (error) {
      record.status = options.signal?.aborted ? 'cancelled' : 'failed';
      throw error;
    } finally {
      record.finishedAt = Date.now(); record.durationMs = record.finishedAt - record.startedAt;
      const p = this.store.state.projects.find(p => p.id === record.projectId);
      if (p) {
        const summary = summarizeUsage(this.store.state.modelUsage.filter(r => r.projectId === p.id));
        p.usage.modelTokens = summary.totalTokens; p.usage.modelUsage = summary;
      }
      await this.save();
    }
  }
  async invoke(e, connection, prompt, options = {}) {
    if (!this.store.state.employees.some(employee => employee.id === e.id)) throw new Error('员工已删除，请重新分配负责人');
    if (this.store.activity.has(e.id)) throw new Error(`${e.name} 正在工作，请等待本次调用完成`);
    const controller = new AbortController();
    const signal = AbortSignal.any([options.signal ?? controller.signal, controller.signal, AbortSignal.timeout(options.timeoutMs ?? 120000)]);
    const activity = { employeeId: e.id, projectId: options.projectId ?? null, taskId: options.taskId ?? null, kind: options.kind ?? 'chat', provider: connection.type, phase: 'waiting', startedAt: Date.now(), lastOutputAt: null, outputChars: 0, controller };
    this.store.activity.set(e.id, activity); let lastBroadcast = 0;
    let lastProgress = Date.now();
    const monitor = setInterval(() => {
      if (options.idleTimeoutMs && Date.now() - lastProgress >= options.idleTimeoutMs && !signal.aborted) {
        controller.abort(new Error('连续无有效进展已达到上限，调用已停止，请核对当前成果'));
      }
      if (activity.phase === 'receiving' && Date.now() - lastProgress > 2000) {
        activity.phase = activity.toolName ? 'tool' : 'waiting';
        this.broadcast(this.store.publicState());
      }
    }, Math.min(500, options.idleTimeoutMs ?? 500));
    this.broadcast(this.store.publicState());
    try {
      if (connection.type === 'api' && options.localFiles) {
        const p = this.project(options.projectId), t = p.tasks.find(t => t.id === options.taskId);
        const operation = { id: id(), cwd: options.cwd, changes: [], shellRuns: [], at: Date.now() };
        t.fileOperations ??= []; t.fileOperations.push(operation);
        options.tools = await this.fileTools(operation, signal, options.writable, options.commands, chunk => {
          lastProgress = Date.now();
          activity.phase = signal.aborted ? 'stopping' : 'receiving'; activity.lastOutputAt = Date.now(); activity.outputChars += chunk.length;
          options.onProgress?.(chunk); this.broadcast(this.store.publicState());
        });
      }
      const output = await this.invokeProvider(connection, prompt, { ...options, employeeId: e.id, signal, onPhase: (phase, toolName) => {
        activity.phase = signal.aborted ? 'stopping' : phase; activity.toolName = toolName ?? null;
        this.broadcast(this.store.publicState());
      }, onProgress: chunk => {
        lastProgress = Date.now();
        activity.phase = signal.aborted ? 'stopping' : 'receiving'; activity.lastOutputAt = Date.now(); activity.outputChars += chunk.length;
        options.onProgress?.(chunk);
        if (Date.now() - lastBroadcast > 200) { lastBroadcast = Date.now(); this.broadcast(this.store.publicState()); }
      } });
      if (signal.aborted || !this.store.state.employees.some(employee => employee.id === e.id)) throw new Error('调用已停止，未接纳后续回复');
      return output;
    } catch (error) {
      if (signal.aborted && signal.reason instanceof Error) throw signal.reason;
      if (!signal.aborted) {
        const text = `调用失败：${this.store.redact(error.message)}`;
        if (options.projectId) this.message(this.project(options.projectId), e.name, text);
        else (this.store.state.employeeChats[e.id] ??= []).push({ id: id(), actor: '系统', text, type: 'event', at: Date.now() });
        await this.save();
      }
      throw error;
    } finally {
      clearInterval(monitor);
      if (this.store.activity.get(e.id) === activity) this.store.activity.delete(e.id);
      this.broadcast(this.store.publicState());
    }
  }
  fileTools(operation, signal, writable = true, commands = false, onProgress) {
    return createLocalTools({ cwd: operation.cwd, writable, commands, signal, changes: operation.changes, shellRuns: operation.shellRuns ??= [], onProgress, backupDir: join(this.store.dir, 'file-backups', operation.id), secrets: Object.values(this.store.secrets), onChange: () => this.save() });
  }
  async directWork(p, e, text, task) {
    if (this.directActive.has(p.id)) throw new Error('项目仍有直接工作正在执行');
    this.directActive.add(p.id);
    try { return await this.performDirectWork(p, e, text, task); }
    finally { this.directActive.delete(p.id); }
  }
  async performDirectWork(p, e, text, task) {
    if (this.active.has(p.id) || [...this.store.activity.values()].some(a => a.projectId === p.id)) throw new Error('项目仍有调用正在执行，请先等待完成或暂停');
    if (['cancelled', 'completed'].includes(p.status)) throw new Error('项目已经结束，请创建新项目安排工作');
    const connection = this.connection(e);
    const cwd = p.git?.workspace ?? p.directory;
    // Resolve before creating a task so invalid directories do not leave running records.
    if (connection.type === 'api') await createLocalTools({ cwd });
    const t = task ?? { id: id(), name: '直接指派：' + text.replace(/@[\S]+\s*/, '').slice(0, 60), role: e.role, employeeId: e.id, goal: text, direct: true, method: '按用户直接指令读取、写入、精确编辑和运行 Bash 测试／本地命令；文件工具修改保留撤销记录，命令副作用需核对。', dependencies: [], history: [], versions: [], rounds: 0, stage: '', report: '' };
    if (!task) p.tasks.push(t);
    t.status = 'running'; t.goal = text; t.stage = '用户直接指派';
    this.updateReport(p, t, `任务理解：${text}\n实现方式：${t.method}\n工作目录：${cwd}`);
    this.message(p, e.name, `${t.name} 开始。\n${t.method}\n工作目录：${cwd}`, 'task', t.id); await this.save();
    try {
      if (connection.type !== 'api') p.usage.calls++;
      const output = await this.invoke(e, connection, `项目：${p.name}\n角色：${e.role}，${e.name}\n员工规范：${e.instructions}\n生效决定：${JSON.stringify(p.decisions)}\n项目知识：${JSON.stringify(p.knowledge)}\n用户直接指令：${text}\n此前成果：${t.versions.at(-1)?.text ?? ''}\n用户授权本次本地文件工作，直接执行；先简述实现方向，完成后报告实际修改和验证。不得提交、集成、推送或部署。`, { projectId: p.id, taskId: t.id, kind: 'task', cwd, timeoutMs: p.taskLimits.executionMinutes * 60000, idleTimeoutMs: p.taskLimits.idleMinutes * 60000, localFiles: true, writable: true, commands: true, onProgress: chunk => { t.liveOutput = ((t.liveOutput ?? '') + this.store.redact(chunk)).slice(-16000); } });
      const version = { id: id(), text: this.store.redact(output), at: Date.now(), provider: connection.type };
      t.versions.push(version); t.versionId = version.id; t.status = 'done'; t.stage = t.fileOperations?.some(o=>o.shellRuns?.length) ? '直接工作完成，命令副作用需核对；可返工' : '直接工作完成，可返工或撤销'; this.updateReport(p, t, version.text);
      p.artifacts.push({ id: id(), taskId: t.id, name: t.name, versionId: version.id, text: version.text, at: Date.now() });
      this.message(p, e.name, output, 'reply', t.id);
    } catch (error) { t.status = 'blocked'; t.stage = '直接工作已停止，核对已保存改动后返工或撤销'; this.updateReport(p, t, this.store.redact(error.message)); this.message(p, '系统', `${t.name} 已停止：${error.message}`, 'event', t.id); throw error; }
    finally {
      if (connection.type === 'harness' || t.fileOperations?.some(o => !o.undone && (o.changes.length || o.shellRuns?.length))) this.invalidateFileReview(p);
      await this.save();
    }
    return t;
  }
  invalidateFileReview(p) {
    delete p.reviewedHash;
    for (const a of p.approvals) if (['review', 'submit', 'acceptance'].includes(a.kind) && ['pending', 'deferred'].includes(a.status)) a.status = 'superseded';
    for (const t of p.tasks) if (!t.direct && ['Reviewer', '交付负责人'].includes(t.role) && ['done', 'review'].includes(t.status)) t.status = 'pending';
  }
  async undoDirect(p, taskId) {
    if (this.directActive.has(p.id) || this.active.has(p.id) || [...this.store.activity.values()].some(a => a.projectId === p.id)) throw new Error('先停止项目调用，再撤销文件修改');
    this.directActive.add(p.id);
    try { return await this.performUndoDirect(p, taskId); }
    finally { this.directActive.delete(p.id); }
  }
  async performUndoDirect(p, taskId) {
    const t = p.tasks.find(t => t.id === taskId);
    if (!t?.direct) throw new Error('仅直接工作支持文件撤销');
    if (t.fileOperations?.some(o => !o.undone && o.shellRuns?.length)) throw new Error('本次任务执行过 Bash 命令，命令副作用没有逐文件撤销记录。请通过员工返工核对并撤销；不会自动重置目录或 Git 历史。');
    if (!t.fileOperations?.length && t.versions.some(v => v.provider === 'harness')) throw new Error('命令 Harness 未提供逐文件撤销记录，请通过员工返工核对并撤销；不会自动重置仓库');
    let count = 0;
    for (const operation of [...(t.fileOperations ?? [])].reverse()) {
      if (operation.undone) continue;
      count += await (await this.fileTools(operation)).undo(); operation.undone = true; await this.save();
    }
    t.status = 'cancelled'; t.stage = '用户已撤销'; this.invalidateFileReview(p);
    this.message(p, '系统', `已撤销 ${t.name} 的 ${count} 项文件修改，聊天和成果历史保留。`, 'event', t.id); await this.save();
  }
  async deleteEmployee(employeeId, confirmed) {
    if (confirmed !== true) throw new Error('删除员工需要确认');
    const employee = this.store.state.employees.find(e => e.id === employeeId);
    if (!employee) throw new Error('员工不存在或已经删除');
    const activity = this.store.activity.get(employeeId);
    activity?.controller.abort();
    if (activity) activity.phase = 'stopping';
    (this.store.state.deletedEmployees ??= []).push({ ...employee, deletedAt: Date.now() });
    this.store.state.employees = this.store.state.employees.filter(e => e.id !== employeeId);
    for (const preset of this.store.state.presets) preset.employeeIds = preset.employeeIds.filter(id => id !== employeeId);
    for (const p of this.store.state.projects) {
      if (!p.employeeIds.includes(employeeId)) continue;
      p.employeeIds = p.employeeIds.filter(id => id !== employeeId);
      const unfinished = p.tasks.filter(t => t.employeeId === employeeId && !['done', 'cancelled'].includes(t.status));
      if (unfinished.length || activity?.projectId === p.id) {
        if (!['completed', 'cancelled'].includes(p.status)) await this.pause(p);
        for (const t of unfinished) { t.status = 'blocked'; t.employeeName = employee.name; t.employeeId = null; t.stage = '负责人已删除，待重新分配'; }
        for (const a of p.approvals) if (['pending', 'deferred'].includes(a.status) && (['start', 'continue', 'change', 'submit'].includes(a.kind) || unfinished.some(t => t.id === a.taskId))) a.status = 'superseded';
      }
      for (const t of p.tasks) if (t.employeeId === employeeId) t.employeeName = employee.name;
      for (const a of p.approvals) if (a.employeeId === employeeId && ['pending', 'deferred'].includes(a.status)) a.status = 'superseded';
      this.message(p, '系统', `${employee.name} 已由用户确认删除。历史成果与记录保留；未完成任务需重新分配负责人。`);
    }
    await this.save();
  }
  async deleteProject(projectId, confirmed) {
    if (confirmed !== true) throw new Error('删除群聊需要确认');
    const p = this.store.state.projects.find(p => p.id === projectId);
    if (!p) throw new Error('群聊不存在或已经删除');
    if (this.active.has(p.id) || this.directActive.has(p.id) || [...this.store.activity.values()].some(a => a.projectId === p.id)) throw new Error('群聊仍有调用正在执行，请先取消项目并等待停止后再删除');
    (this.store.state.deletedProjects ??= []).push({ id: p.id, name: p.name, directory: p.directory, deletedAt: Date.now() });
    this.store.state.projects = this.store.state.projects.filter(x => x.id !== p.id);
    await this.save();
  }
  createProject(input) {
    const employeeIds = [...new Set(input.employeeIds ?? [])];
    const p = { id: id(), name: String(input.name ?? '').trim(), directory: String(input.directory ?? '').trim(), goal: String(input.goal ?? '').trim(), employeeIds, status: 'draft', createdAt: Date.now(), tasks: [], messages: [], approvals: [], decisions: [], knowledge: [], artifacts: [], usage: { calls: 0, executionMs: 0 }, limits: { calls: input.maxCalls ? Number(input.maxCalls) : null, concurrent: 1, runWindow: null }, taskLimits: { ...this.store.state.settings }, mode: input.mode === 'code' ? 'code' : 'documents' };
    p.presetId = input.preset || null;
    if (!p.name || !p.goal || !p.directory) throw new Error('请填写项目名称、目录和目标');
    if (p.limits.calls !== null && (!Number.isFinite(p.limits.calls) || p.limits.calls < 1)) throw new Error('调用上限必须为正数或无限制');
    for (const role of ['产品经理', '架构师', '执行工程师', 'Reviewer', '交付负责人']) if (!this.employee(p, role)) throw new Error(`团队缺少 ${role}`);
    if (this.employee(p, '执行工程师').id === this.employee(p, 'Reviewer').id) throw new Error('执行和 Review 必须独立');
    this.message(p, '你', p.goal, 'user'); this.store.state.projects.unshift(p); return p;
  }
  buildPlan(p) {
    if (p.status !== 'draft') throw new Error('项目已经有计划');
    const labels = ['需求与验收规划', '架构设计', '功能实现与自检', '独立 Review', '交付准备'];
    const roles = ['产品经理', '架构师', '执行工程师', 'Reviewer', '交付负责人'];
    const methods = [
      '梳理目标、范围、假设和可验证验收项；发现关键问题时提出建议，等待用户审批。',
      '根据已批准需求定义模块、数据与接口；比较实现方式，说明关键假设与影响。',
      '依据生效方案完成实现并自检，说明文件范围、实现方法、验证和局限；禁止 Git commit、集成、推送或部署。',
      '独立核对需求、实现方案、成果与验证证据；输出通过、需要修改或被阻塞，并给出具体复查方法。',
      '整理成果、运行说明、Review 和验收证据，准备提交材料；用户批准前禁止集成、Git commit、推送、部署。'
    ];
    const template = this.store.state.presets.find(x => x.id === p.presetId);
    p.tasks = labels.map((name, i) => ({ id: id(), name, employeeId: this.employee(p, roles[i]).id, role: roles[i], goal: p.goal, method: template?.workflow?.find(x => x.role === roles[i])?.method ?? methods[i], status: 'pending', stage: '', dependencies: [], report: '', history: [], versions: [], rounds: 0 }));
    p.tasks.forEach((t, i) => { t.dependencies = i ? [p.tasks[i - 1].id] : []; });
    p.status = 'awaiting_start';
    this.approval(p, 'start', '请确认项目启动计划', `目标：${p.goal}\n路线：需求规划 → 架构 → 执行 → 独立 Review → 交付准备。\n实现模式：${p.mode === 'code' ? 'Git 独立工作区；员工串行执行，批准后本地提交和集成' : '方案与文档成果，不自动执行代码'}。\n本计划由模板生成，尚未由模型分析；批准后产品经理先交付详细需求和验收建议。\n调用上限：${p.limits.calls ?? '无限制'}；任务执行 ${p.taskLimits.executionMinutes} 分钟，无有效进展 ${p.taskLimits.idleMinutes} 分钟。`, { version: 1 });
  }
  async decide(pid, aid, action, note = '') {
    const p = this.project(pid), a = p.approvals.find(a => a.id === aid);
    if (this.directActive.has(pid)) throw new Error('直接工作仍在进行，请等待完成后处理审批');
    if (!a || !['pending', 'deferred'].includes(a.status)) throw new Error('该审批当前不能操作');
    if (!['approve', 'reject', 'supplement', 'defer'].includes(action)) throw new Error('未知审批动作');
    if (action === 'approve' && ['start', 'change', 'continue', 'review', 'stage'].includes(a.kind)) {
      for (let i = 0; this.active.has(pid) && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 10));
      if (this.active.has(pid)) throw new Error('前一次执行尚未停止，请稍后确认');
    }
    if (action === 'approve' && ['stage', 'review'].includes(a.kind)) {
      const task = p.tasks.find(t => t.id === a.taskId);
      if (!task || task.versionId !== a.versionId || task.status !== 'review') throw new Error('成果版本或任务状态已变化，请重新准备审批');
    }
    a.note = this.store.redact(note); a.decidedAt = Date.now();
    a.status = { approve: 'approved', reject: 'rejected', supplement: 'needs_info', defer: 'deferred' }[action];
    this.message(p, '你', `${a.title}：${{ approve: '批准', reject: '拒绝', supplement: '要求补充', defer: '暂缓' }[action]}${note ? '\n' + note : ''}`, 'user');
    if (action !== 'approve') {
      if (action === 'supplement' || action === 'reject') { p.status = 'paused'; this.message(p, '产品经理', '已记录意见。请更新任务方案或补充材料，再生成新的审批；旧决定不会用于新方案。'); }
      await this.save(); return;
    }
    if (a.kind === 'start' || a.kind === 'change' || a.kind === 'continue') {
      if (a.kind === 'start' && p.mode === 'code' && !p.git) {
        try { p.git = await prepareWorkspace(p, this.store.dir); }
        catch (e) { a.status = 'failed'; a.result = this.store.redact(e.message); p.status = 'blocked'; await this.save(); throw e; }
      }
      if (a.kind === 'change') {
        p.decisions.push({ id: id(), text: a.body, at: Date.now() });
        for (const t of p.tasks) if (t.status === 'blocked') t.status = 'pending';
      }
      p.status = 'running'; await this.save(); this.run(p.id).catch(e => this.fail(p, e));
    } else if (a.kind === 'review' || a.kind === 'stage') {
      const t = p.tasks.find(t => t.id === a.taskId);
      if (!t || t.versionId !== a.versionId) throw new Error('Review 成果版本已变化');
      t.status = 'done'; p.status = 'running'; await this.save(); this.run(p.id).catch(e => this.fail(p, e));
    } else if (a.kind === 'submit') {
      a.status = 'executing'; await this.save();
      try {
        const result = await submitApproved(p, a.snapshot);
        a.status = 'completed'; a.result = result; p.status = 'awaiting_acceptance';
        this.message(p, '交付负责人', `提交完成：${result.commit}\n${result.action}\n集成后运行验证仍须实际检查，不能把提交成功作为测试通过。`);
        this.acceptance(p);
      } catch (e) { a.status = 'failed'; a.result = this.store.redact(e.message); p.status = 'blocked'; this.message(p, '交付负责人', `提交停止：${e.message}`); }
      await this.save();
    } else if (a.kind === 'acceptance') {
      p.status = 'completed'; this.message(p, '系统', '用户已接受交付，项目完成。可提炼经验或保存工作流模板。'); await this.save();
    } else if (a.kind === 'memory') {
      const e = this.store.state.employees.find(e => e.id === a.employeeId);
      if (!e) throw new Error('员工已删除');
      e.knowledge.push({ id: id(), text: a.body, projectId: p.id, at: Date.now() }); await this.save();
    }
  }
  acceptance(p) { this.approval(p, 'acceptance', '最终交付待验收', '请查看成果、运行说明、Review 和验证证据。接受后项目正式完成；新增要求与原需求修复应分别记录。'); }
  async fail(p, error) { if (!['paused', 'cancelled', 'awaiting_decision'].includes(p.status)) p.status = 'blocked'; this.message(p, '产品经理', `执行停止：${error.message}\n已保存当前状态，相关任务不会自动重跑。`); await this.save(); }
  updateReport(p, t, report) {
    t.history.push({ at: Date.now(), report: t.report, status: t.status });
    t.report = this.store.redact(report); t.updatedAt = Date.now();
  }
  async run(pid) {
    if (this.active.has(pid) || this.directActive.has(pid)) throw new Error('项目已在执行');
    const p = this.project(pid), controller = new AbortController();
    this.active.set(pid, controller);
    try {
      while (p.status === 'running' && !controller.signal.aborted) {
        const t = p.tasks.find(t => !t.direct && t.status === 'pending' && t.dependencies.every(dep => p.tasks.find(x => x.id === dep)?.status === 'done'));
        if (!t) {
          if (p.tasks.every(t => t.status === 'done')) {
            p.status = p.mode === 'code' ? 'awaiting_submission' : 'awaiting_acceptance';
            if (p.mode === 'code') this.message(p, '交付负责人', '成果已准备。请核查后点击“准备提交审批”，固定差异版本供你审批。');
            else this.acceptance(p);
            await this.save();
          }
          break;
        }
        if (p.limits.calls !== null && p.usage.calls >= p.limits.calls) {
          p.status = 'blocked'; this.message(p, '产品经理', '调用预算已达到上限。成果已保存，请修改限制后明确继续。'); await this.save(); break;
        }
        const e = this.store.state.employees.find(e => e.id === t.employeeId), connection = this.connection(e);
        const busy = this.store.activity.has(e.id) || this.store.state.projects.some(other => other.id !== p.id && other.tasks.some(x => x.employeeId === e.id && x.status === 'running'));
        if (busy) { p.status = 'paused'; this.message(p, '产品经理', `${e.name} 正在其他项目工作，本项目已排队等待。请在其完成后继续。`); await this.save(); break; }
        t.status = 'running'; const start = Date.now(); let lastProgress = start, raw = '';
        this.updateReport(p, t, `任务理解：${t.goal}\n实现方式：${t.method}\n当前：准备执行；尚无已验证成果。`);
        this.message(p, e.name, `${t.name} 开始。\n${t.method}`, 'task', t.id); await this.save();
        const timer = setInterval(() => {
          if (Date.now() - lastProgress > p.taskLimits.idleMinutes * 60000) { controller.abort(); return; }
          this.updateReport(p, t, `${t.report.split('\n最近状态：')[0]}\n最近状态：执行仍在进行，${raw ? '已有工具输出，尚未判定完成' : '没有新的可验证进展'}。`);
          this.save().catch(() => {});
        }, Math.max(5, this.store.state.settings.reportSeconds) * 1000);
        let output;
        const reviewStart = t.role === 'Reviewer' && p.git ? (await snapshot(p)).hash : null;
        try {
          const upstream = p.tasks.filter(x => t.dependencies.includes(x.id)).map(x => `${x.name}\n${x.report}`).join('\n');
          const prompt = `项目：${p.name}\n目标：${p.goal}\n角色：${e.role}，${e.name}\n规范：${e.instructions}\n任务：${t.name}\n实现方式：${t.method}\n生效决定：${p.decisions.map(d => d.text).join('\n')}\n项目知识：${p.knowledge.map(k => k.text).join('\n')}\n员工经验：${e.knowledge.map(k => k.text).join('\n')}\n上游交接：${upstream}\n重要：不得 commit、merge、push、部署或修改主目录；代码模式只能在给定工作区修改文件。重要方案变更输出 REQUEST_DECISION，并说明建议与影响；不要继续扩大范围。Reviewer 最后一行输出 REVIEW_PASS 或 REVIEW_CHANGES 或 REVIEW_BLOCKED，附可核实证据。报告包含方法、依据、进度、验证、问题、下一步。API 提供 read／bash／edit／write 和辅助目录浏览。执行工程师可读写并执行 Bash，Reviewer 与交付负责人可运行验证命令但不得修改源码；产品经理和架构师仅读取。必须实际执行测试后根据退出码与输出汇报。`;
          if (connection.type !== 'api') p.usage.calls++;
          output = await this.invoke(e, connection, prompt, {
            projectId: p.id, taskId: t.id, kind: 'task',
            cwd: p.git?.workspace ?? p.directory, signal: controller.signal,
            localFiles: connection.type === 'api', writable: t.role === '执行工程师', commands: ['执行工程师', 'Reviewer', '交付负责人'].includes(t.role),
            timeoutMs: p.taskLimits.executionMinutes * 60000,
            onProgress: chunk => { lastProgress = Date.now(); raw = (raw + this.store.redact(chunk)).slice(-16000); t.liveOutput = raw; },
          });
        } finally { clearInterval(timer); p.usage.executionMs += Date.now() - start; }
        if (controller.signal.aborted) throw new Error('执行已停止；请核查状态后继续');
        const version = { id: id(), text: this.store.redact(output), at: Date.now(), provider: connection.type };
        t.versions.push(version); t.versionId = version.id; this.updateReport(p, t, version.text);
        p.artifacts.push({ id: id(), taskId: t.id, name: t.name, versionId: version.id, text: version.text, at: Date.now() });
        if (output.includes('REQUEST_DECISION')) {
          t.status = 'blocked'; p.status = 'awaiting_decision';
          this.approval(p, 'change', '实现方向需要确认', version.text, { taskId: t.id });
          // The user edits or requeues the blocked task after reviewing the suggestion.
          await this.save(); break;
        }
        if (['产品经理', '架构师'].includes(t.role)) {
          t.status = 'review'; p.status = 'awaiting_decision';
          this.approval(p, 'stage', `${t.role === '产品经理' ? '详细需求与验收标准' : '架构与实现方案'}待确认`, `${version.text}\n确认本版本后才推进下一阶段。`, { taskId: t.id, versionId: t.versionId });
          await this.save(); break;
        }
        if (t.role === 'Reviewer') {
          if (p.git) {
            const reviewEnd = (await snapshot(p)).hash;
            if (reviewStart !== reviewEnd) throw new Error('Review 期间成果发生变化，需要重新 Review');
            p.reviewedHash = reviewEnd;
          }
          t.status = 'review'; p.status = 'awaiting_review';
          this.approval(p, 'review', '请核查独立 Review 结论', `${version.text}\n用户核查后可批准继续；存在问题时使用返工。`, { taskId: t.id, versionId: t.versionId });
          // MVP requires human validation of reviewer output, never trusts a model token as proof.
          await this.save(); break;
        }
        t.status = 'done'; this.message(p, e.name, `${t.name} 阶段成果已生成，可在任务卡片查看。`, 'task', t.id);
        await this.save();
      }
    } finally {
      this.active.delete(pid);
      for (const t of p.tasks) if (t.status === 'running') t.status = 'blocked';
      await this.save();
    }
  }
  async pause(p, cancel = false) {
    p.status = cancel ? 'cancelled' : 'paused'; this.active.get(p.id)?.abort();
    for (const activity of this.store.activity.values()) if (activity.projectId === p.id) { activity.phase = 'stopping'; activity.controller.abort(); }
    this.message(p, '系统', cancel ? '已请求取消。正在执行的操作会尝试停止，成果和记录保留。' : '已请求暂停。正在执行的操作会尝试停止，请核查实际任务状态。'); await this.save();
  }
  async resume(p) {
    if (this.active.has(p.id)) throw new Error('停止尚未完成，请稍后再继续');
    if (!['paused', 'blocked'].includes(p.status)) throw new Error('当前项目不能直接恢复');
    if (p.tasks.some(t => !this.store.state.employees.some(e => e.id === t.employeeId) && !['done', 'cancelled'].includes(t.status))) throw new Error('请先为负责人已删除的任务分配员工');
    if (!p.approvals.some(a => a.kind === 'start' && a.status === 'approved')) {
      this.approval(p, 'start', '更新后的项目启动计划待确认', `目标：${p.goal}\n团队：${p.employeeIds.map(id => this.store.state.employees.find(e => e.id === id)?.name).filter(Boolean).join('、')}\n任务与实现方式：\n${p.tasks.map(t => `${t.name}：${t.method}`).join('\n')}\n批准后按更新后的负责人执行；成果版本与提交仍分别审批。`);
      for (const t of p.tasks) if (t.status === 'blocked') t.status = 'pending';
      p.status = 'awaiting_start'; await this.save(); return;
    }
    if (p.tasks.some(t => t.status === 'review')) throw new Error('有阶段方案或 Review 待确认，请先处理审批；要求补充后使用返工重新生成成果');
    for (const t of p.tasks) if (t.status === 'blocked') t.status = 'pending';
    this.approval(p, 'continue', '请确认接续执行', '确认已经核查上次操作、外部会话和成果。本版将使用任务摘要新建调用，不会假装恢复原 Harness 会话。'); p.status = 'awaiting_decision'; await this.save();
  }
  async change(p, text) {
    await this.pause(p); this.message(p, '你', text, 'user');
    const e = this.employee(p, '产品经理'), c = this.connection(e);
    const result = await this.invoke(e, c, `目标：${p.goal}\n用户变更：${text}\n现有任务：${JSON.stringify(p.tasks.map(t => ({ name: t.name, status: t.status, method: t.method })))}\n请分析问题、证据、推荐方案与实现方法、理由、备选方案、可保留成果、返工和影响。只给建议，不执行。`, { projectId: p.id, kind: 'change', cwd: p.directory, timeoutMs: 120000 });
    p.usage.calls++; this.approval(p, 'change', '产品经理提交方向调整建议', this.store.redact(result)); p.status = 'awaiting_decision'; await this.save();
  }
  async rework(p, taskId, note) {
    if (!note.trim()) throw new Error('请写明返工要求');
    const direct = p.tasks.find(t => t.id === taskId && t.direct);
    if (direct) {
      const e = this.store.state.employees.find(e => e.id === direct.employeeId);
      if (!e) throw new Error('员工已删除，请重新分配');
      direct.rounds++;
      return this.directWork(p, e, direct.goal + '\n返工要求：' + note, direct);
    }
    await this.pause(p);
    const t = p.tasks.find(t => t.id === taskId); if (!t) throw new Error('任务不存在');
    t.rounds++; t.method += '\n返工要求：' + note;
    const affected = new Set([t.id]);
    let changed = true;
    while (changed) { changed = false; for (const x of p.tasks) if (!affected.has(x.id) && x.dependencies.some(d => affected.has(d))) { affected.add(x.id); changed = true; } }
    for (const x of p.tasks) if (affected.has(x.id)) x.status = 'pending';
    for (const a of p.approvals) if (['pending', 'deferred'].includes(a.status)) a.status = 'superseded';
    p.status = 'paused'; this.message(p, '产品经理', `返工：${t.name}\n${note}\n下游任务重新检查，旧审批失效。${t.rounds >= p.taskLimits.reviewRounds ? '已达到返工上限，继续前需审批。' : ''}`); await this.save();
  }
  async prepareSubmission(p) {
    if (this.active.has(p.id) || this.directActive.has(p.id) || !p.tasks.every(t => t.status === 'done' || t.direct && t.status === 'cancelled') || p.mode !== 'code') throw new Error('需完成全部任务与 Review，且为代码模式');
    const snap = await snapshot(p);
    if (p.reviewedHash && p.reviewedHash !== snap.hash) throw new Error('文件已偏离独立 Review 版本，请重新 Review');
    if (!snap.status.trim()) throw new Error('工作区没有代码改动，不能准备代码提交。请查看文本成果或使用方案模式。');
    for (const a of p.approvals) if (a.kind === 'submit' && a.status === 'pending') a.status = 'superseded';
    this.approval(p, 'submit', '批准固定版本的本地提交与集成', `动作：在隔离分支 Git commit，并 fast-forward 集成到 ${p.git.branch}；不推送、不部署。\n版本哈希：${snap.hash}\n文件：\n${snap.status}\n未追踪文件：${snap.files.map(f => f.name).join(', ')}\n差异详情在审批卡片展开查看。`, { snapshot: snap });
    p.status = 'awaiting_submission'; await this.save();
  }
}

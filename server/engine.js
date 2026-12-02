import { id } from './store.js';
import { callProvider } from './providers.js';
import { normalizeUsage, summarizeUsage } from './usage.js';
import { prepareWorkspace, snapshot, submitApproved } from './git.js';
import { createLocalTools } from './local-tools.js';
import { join } from 'node:path';
import { parseProposal, validatePlan, isPlanConfirmation, isResumeRequest } from './planning.js';
import { board, publish, revision, taskContext, resultFields, validateContract, validateTaskResult, compactContract } from './blackboard.js';

export class Engine {
  constructor(store, broadcast = () => {}) { this.store = store; this.broadcast = broadcast; this.active = new Map(); this.directActive = new Set(); }
  project(pid) { const p = this.store.state.projects.find(p => p.id === pid); if (!p) throw new Error('项目不存在'); return p; }
  async save() { await this.store.save(); this.broadcast(this.store.publicState()); }
  message(p, actor, text, type = 'event', taskId) {
    p.messages.push({ id: id(), actor, text: this.store.redact(text), type, taskId, at: Date.now() });
  }
  approval(p, kind, title, body, extra = {}) {
    const a = { id: id(), kind, title, body, status: 'pending', at: Date.now(), ...extra };
    p.approvals.push(a); this.message(p, '产品经理', title + '\n' + body, 'decision'); p.messages.at(-1).approvalId = a.id; return a;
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
    if (connection.type === 'api' && (options.payload || !options.tools) && options.projectId) {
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
        const task = options.projectId && this.project(options.projectId).tasks.find(t => t.id === options.taskId);
        if (task?.workflowVersion === 2) publish(this.project(options.projectId), this.store, task, 'execution_phase', { phase, toolName: toolName ?? null });
        options.onPhase?.(phase, toolName);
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
    this.message(p, e.name, `${t.name} 开始。\n${t.method || '先与下游确认交付格式，再由执行人说明方法并执行。'}\n工作目录：${cwd}`, 'task', t.id); await this.save();
    try {
      if (connection.type !== 'api') p.usage.calls++;
      const output = await this.invoke(e, connection, `项目：${p.name}\n角色：${e.role}，${e.name}\n员工规范：${e.instructions}\n生效决定：${JSON.stringify(p.decisions)}\n项目知识：${JSON.stringify(p.knowledge)}\n用户直接指令：${text}\n此前成果：${t.versions.at(-1)?.text ?? ''}\n${t.resumeContext ?? ''}\n用户授权本次本地文件工作，直接执行；先简述实现方向，完成后报告实际修改和验证。不得提交、集成、推送或部署。`, { projectId: p.id, taskId: t.id, kind: 'task', cwd, timeoutMs: p.taskLimits.executionMinutes * 60000, idleTimeoutMs: p.taskLimits.idleMinutes * 60000, localFiles: true, writable: true, commands: true, onProgress: chunk => { t.liveOutput = ((t.liveOutput ?? '') + this.store.redact(chunk)).slice(-16000); } });
      const version = { id: id(), text: this.store.redact(output), at: Date.now(), provider: connection.type };
      delete t.resumeContext;
      t.versions.push(version); t.versionId = version.id; t.status = 'done'; t.stage = t.fileOperations?.some(o=>o.shellRuns?.length) ? '直接工作完成，命令副作用需核对；可返工' : '直接工作完成，可返工或撤销'; this.updateReport(p, t, version.text);
      p.artifacts.push({ id: id(), taskId: t.id, name: t.name, versionId: version.id, text: version.text, at: Date.now() });
      this.message(p, e.name, output, 'reply', t.id);
    } catch (error) { t.status = 'blocked'; t.stage = '直接工作已停止，可继续当前任务或返工／撤销'; this.updateReport(p, t, this.store.redact(error.message)); this.message(p, '系统', `${t.name} 已停止：${error.message}\n解决问题后发送“继续”接续当前任务；已有改动和操作记录保留。`, 'event', t.id); throw error; }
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
  assertRecordDeletion(p, confirmed) {
    if (confirmed !== true) throw new Error('清理记录需要确认');
    if (this.active.has(p.id) || this.directActive.has(p.id) || [...this.store.activity.values()].some(a => a.projectId === p.id) || p.tasks.some(t => t.status === 'running') || p.approvals.some(a => a.status === 'executing')) throw new Error('项目仍在执行，请先暂停并等待停止后再清理');
  }
  async clearProject(projectId, confirmed) {
    const p = this.project(projectId); this.assertRecordDeletion(p, confirmed);
    const keep = new Set(['id', 'name', 'directory', 'goal', 'employeeIds', 'createdAt', 'limits', 'taskLimits', 'mode', 'presetId', 'git']);
    for (const key of Object.keys(p)) if (!keep.has(key)) delete p[key];
    if (p.git) p.workspaceNeedsVerification = true;
    Object.assign(p, { status: 'draft', tasks: [], messages: [], approvals: [], decisions: [], knowledge: [], artifacts: [], usage: { calls: 0, executionMs: 0 } });
    this.store.state.modelUsage = (this.store.state.modelUsage ?? []).filter(r => r.projectId !== p.id);
    await this.save();
  }
  invalidateDeletedWorkflow(p) {
    delete p.reviewedHash; delete p.resumeTaskId; delete p.lastHandoffTaskId;
    for (const a of p.approvals) if (['start', 'plan', 'continue', 'stage', 'review', 'submit', 'acceptance'].includes(a.kind) && ['approved', 'pending', 'deferred'].includes(a.status)) a.status = 'superseded';
    for (const t of p.tasks) if (!t.direct && !['done', 'cancelled'].includes(t.status)) { t.status = 'blocked'; t.stage = '工作流记录已删除，需重新规划并批准'; }
    delete p.managedPlanId; delete p.planningRequest;
    p.needsReplan = true;
    p.status = 'paused';
  }
  async deleteTask(projectId, taskId, confirmed) {
    const p = this.project(projectId); this.assertRecordDeletion(p, confirmed);
    const task = p.tasks.find(t => t.id === taskId); if (!task) throw new Error('任务不存在或已经删除');
    const approvals = new Set(p.approvals.filter(a => a.taskId === taskId).map(a => a.id));
    p.tasks = p.tasks.filter(t => t.id !== taskId);
    p.artifacts = p.artifacts.filter(a => a.taskId !== taskId);
    const linkedMessages = new Set(p.approvals.filter(a => approvals.has(a.id)).map(a => a.title + '\n' + a.body));
    p.messages = p.messages.filter(m => m.taskId !== taskId && !approvals.has(m.approvalId) && !(m.type === 'decision' && !m.approvalId && linkedMessages.has(m.text)));
    p.approvals = p.approvals.filter(a => !approvals.has(a.id));
    if (p.blackboard) { p.blackboard.events = p.blackboard.events.filter(e => e.taskId !== taskId); p.blackboard.events.forEach((e, i) => { e.sequence = i + 1; }); p.blackboard.revisions = []; }
    if (!task.direct || p.tasks.some(t => t.dependencies.includes(taskId)) || approvals.size) this.invalidateDeletedWorkflow(p);
    this.message(p, '系统', `已删除任务“${task.name}”及关联成果记录。本地文件保留。${!task.direct ? '原计划已失效，请重新发送需求并批准新计划。' : ''}`);
    await this.save();
  }
  async deleteApproval(projectId, approvalId, confirmed) {
    const p = this.project(projectId); this.assertRecordDeletion(p, confirmed);
    const approval = p.approvals.find(a => a.id === approvalId); if (!approval) throw new Error('审批不存在或已经删除');
    p.approvals = p.approvals.filter(a => a.id !== approvalId);
    p.messages = p.messages.filter(m => m.approvalId !== approvalId && !(m.type === 'decision' && !m.approvalId && m.text === approval.title + '\n' + approval.body));
    if (approval.kind !== 'memory') this.invalidateDeletedWorkflow(p);
    if (p.blackboard) p.blackboard.revisions = [];
    this.message(p, '系统', `已删除审批“${approval.title}”。${approval.kind !== 'memory' ? '原流程授权已失效，请重新规划并批准；删除不代表批准或已执行。' : '已生效经验保留。'}`);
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
  members(p) { return this.store.state.employees.filter(e => p.employeeIds.includes(e.id)); }
  async managerCall(p, prompt, signal) {
    if (p.limits.calls !== null && p.usage.calls >= p.limits.calls) throw new Error('调用预算已达到上限，请调整限制');
    const e = this.employee(p, '产品经理'), c = this.connection(e);
    if (c.type !== 'api') p.usage.calls++;
    const cwd = p.git?.workspace ?? p.directory;
    return this.invoke(e, c, prompt + '\n只规划谁干什么和前置等待，不读取项目源码或决定技术实现。结论依据不足时明确标注。', { projectId: p.id, kind: 'planning', cwd, signal, timeoutMs: p.taskLimits.executionMinutes * 60000, idleTimeoutMs: p.taskLimits.idleMinutes * 60000 });
  }
  async managerMessage(p, text) {
    if (isResumeRequest(text)) return this.resume(p);
    if (this.active.has(p.id) || this.directActive.has(p.id) || [...this.store.activity.values()].some(a => a.projectId === p.id)) throw new Error('项目正在工作，请先暂停并等待停止再调整计划');
    if (['cancelled', 'completed'].includes(p.status)) throw new Error('项目已经结束，请创建新项目');
    if (isPlanConfirmation(text)) {
      const pending = p.approvals.filter(a => a.kind === 'plan' && ['pending', 'deferred'].includes(a.status));
      if (pending.length !== 1) throw new Error('没有唯一的待确认任务计划，请先让产品经理生成计划；提交和验收请使用对应审批卡片');
      return this.decide(p.id, pending[0].id, 'approve', text);
    }
    const controller = new AbortController(); this.active.set(p.id, controller);
    const previousStatus = p.status;
    p.planningRequest = { text: this.store.redact(text), at: Date.now(), status: 'running', attempts: [] };
    p.status = 'planning';
    try {
      this.message(p, this.employee(p, '产品经理').name, '正在结合最新群聊和群成员整理计划；确认后将实际派发任务。'); await this.save();
      let output = await this.managerCall(p, `你是本群产品经理，只负责拆分谁干什么、验收标准和前置等待，记录实际进度；实现方法由执行人决定。\n项目目标：${p.goal}\n最新用户消息：${text}\n最近群聊中的用户需求（旧建议不能覆盖最新需求）：${JSON.stringify(p.messages.filter(m => m.type === 'user').slice(-8).map(m => ({ text: m.text.slice(0, 6000), at: m.at })))}\n生效决定摘要：${JSON.stringify(p.decisions.filter(d => !d.planId).slice(-8).map(d => ({ text: d.text.slice(0, 3000), scope: d.scope, taskId: d.taskId })))}\n已有任务状态：${JSON.stringify(p.tasks.map(t => ({ name: t.name, status: t.status, summary: t.result?.summary ?? t.report.slice(0, 600) })))}\n可用群成员：${JSON.stringify(this.members(p).map(e => ({ id: e.id, name: e.name, role: e.role, instructions: e.instructions })))}\n只做规划，不执行文件修改和命令。普通问题输出 JSON {"kind":"reply","text":"回答"}；关键问题未明确时输出同格式提出问题。新任务或调整计划输出 JSON {"kind":"plan","workflowVersion":2,"summary":"目标范围、假设和不包含的工作","tasks":[{"key":"唯一标识","name":"任务名称","employeeId":"群成员ID","goal":"具体目标","acceptance":"可验证验收标准","dependencies":["上游标识"]}]}。每项任务必须提供 dependencies 字符串数组，无依赖写 []，依赖引用任务 key，不能使用 null、字符串或对象。workflowVersion 必须为 2。禁止分配给产品经理实现或设计任务，禁止规定技术实现方法；每项仅定义任务目标、执行人、验收、前置等待。任务列表顺序即执行顺序，同一层按列表顺序串行执行。按最新需求拆解，可选择群内同角色员工和任务数量，不要求固定五阶段。须包含执行工程师实现、不同员工的独立 Reviewer 核查所有实现、依赖 Review 的交付准备。只列本次任务，不重跑历史任务。批准计划后常规架构与实现自动推进，重要方向变化用 REQUEST_DECISION，提交具体版本与最终验收由用户确认。仅输出完整 JSON。`, controller.signal);
      if (controller.signal.aborted) throw new Error('规划已停止');
      let proposal, tasks;
      const retries = Math.min(2, Math.max(0, Math.floor(p.taskLimits.retries ?? 2)));
      for (let attempt = 0; ; attempt++) {
        controller.signal.throwIfAborted();
        const record = { at: Date.now(), output: this.store.redact(output) }; p.planningRequest.attempts.push(record);
        try {
          proposal = parseProposal(output);
          if (proposal.kind === 'reply' && typeof proposal.text === 'string' && proposal.text.trim()) {
            p.planningRequest.status = 'replied'; p.status = previousStatus; this.message(p, this.employee(p, '产品经理').name, proposal.text, 'reply'); await this.save(); return;
          }
          if (proposal.kind !== 'plan') throw new Error('未知规划结果，须返回 kind=plan 和 summary、tasks，或 kind=reply 和 text');
          tasks = validatePlan(proposal, this.members(p)); break;
        } catch (error) {
          record.error = this.store.redact(error.message); await this.save();
          if (attempt >= retries) throw error;
          this.message(p, '产品经理', `任务计划格式校验未通过，正在修正（${attempt + 1}/${retries}）：${error.message}\n尚未批准或派发任何任务。`); await this.save();
          output = await this.managerCall(p, `修正刚才的任务计划，仅返回完整 JSON，不执行文件或命令，不声称已经派发。\n用户原始需求：${text}\n校验错误：${error.message}\n原始结果：${this.store.redact(output)}\n群成员：${JSON.stringify(this.members(p).map(e => ({ id: e.id, name: e.name, role: e.role })))}\n格式：{"kind":"plan","workflowVersion":2,"summary":"范围、假设","tasks":[{"key":"唯一字符串","name":"任务名称","employeeId":"群成员ID","goal":"目标","acceptance":"验收标准","dependencies":[]}]}。每项字段必填，dependencies 必须为字符串数组，引用已有任务 key，无依赖写 []。工程师实现后由独立 Reviewer 核查全部实现，交付依赖 Review，禁止循环。保留原始需求与有效方案，仅修正校验指出的问题；关键需求无法确定返回 {"kind":"reply","text":"需要明确的问题"}。`, controller.signal);
        }
      }
      for (const a of p.approvals) if (['pending', 'deferred'].includes(a.status) && ['start', 'plan', 'continue', 'submit', 'acceptance'].includes(a.kind)) a.status = 'superseded';
      const plan = { id: id(), workflowVersion: proposal.workflowVersion ?? 1, summary: this.store.redact(proposal.summary), tasks: JSON.parse(this.store.redact(tasks)), at: Date.now() };
      this.approval(p, 'plan', '请确认产品经理任务计划', `${plan.summary}\n\n${plan.tasks.map(t => `${t.name} → ${t.employeeName}（${t.role}）\n目标：${t.goal}\n验收：${t.acceptance}\n依赖：${t.dependencies.join('、') || '无'}`).join('\n\n')}\n\n批准此版本后按任务序列与前置依赖串行执行，负责人在群里交接下一位；产品经理记录进度；重要方向变更、成果集成提交和最终验收分别确认。`, { plan });
      p.planningRequest.status = 'awaiting_approval'; p.status = 'awaiting_start'; await this.save();
    } catch (error) { p.planningRequest.status = controller.signal.aborted ? 'stopped' : 'failed'; if (!controller.signal.aborted) p.status = 'blocked'; this.message(p, '产品经理', `规划未生效：${error.message}\n原始需求已保存，可点击“继续执行”重试规划；没有派发任务。`); await this.save(); throw error; }
    finally { this.active.delete(p.id); }
  }
  activatePlan(p, a) {
    const tasks = validatePlan(a.plan, this.members(p)), ids = new Map(tasks.map(t => [t.key, id()]));
    revision(p, this.store, '批准新计划前');
    // Preserve previous tasks and artifacts. Unfinished work is explicitly superseded by this approved plan.
    for (const t of p.tasks) if (!t.direct && !['done', 'cancelled'].includes(t.status)) { t.status = 'cancelled'; t.stage = '已由新批准计划替代'; }
    for (const t of tasks) p.tasks.push({ ...t, id: ids.get(t.key), dependencies: t.dependencies.map(k => ids.get(k)), planId: a.plan.id, managed: true, status: 'pending', stage: '', report: '', history: [], versions: [], rounds: 0 });
    p.managedPlanId = a.plan.id;
    delete p.needsReplan;
    delete p.lastHandoffTaskId;
    publish(p, this.store, null, 'plan_activated', { planId: a.plan.id, tasks: tasks.map(t => ({ key: t.key, employeeId: t.employeeId, dependencies: t.dependencies })) });
    p.decisions.push({ id: id(), planId: a.plan.id, text: a.body, at: Date.now() });
    for (const other of p.approvals) if (other.id !== a.id && ['pending', 'deferred'].includes(other.status)) other.status = 'superseded';
    delete p.reviewedHash; delete p.workspaceVerification;
    this.message(p, '产品经理', `计划已批准，已建立 ${tasks.length} 项任务。按批准的任务顺序和前置等待执行，负责人逐项交接，产品经理记录实际进度。`);
  }
  async dispatch(p, ready, signal) {
    if (ready.some(t => t.workflowVersion === 2)) {
      signal?.throwIfAborted();
      const t = ready[0], e = this.members(p).find(e => e.id === t.employeeId);
      if (!e || e.role !== t.role) throw new Error('已批准的任务负责人不存在或角色发生变化，请调整任务');
      const previous = p.tasks.find(x => x.id === p.lastHandoffTaskId);
      const actor = previous ? previous.employeeName : this.employee(p, '产品经理').name;
      // The preceding completion message carries the handoff; dispatch is a blackboard event.
      publish(p, this.store, previous ?? t, 'dispatch', { taskId: t.id, taskKey: t.key }, [e.id]);
      await this.save(); return t;
    }
    const tasks = p.tasks.filter(t => t.planId === p.managedPlanId);
    const output = await this.managerCall(p, `你是产品经理，在已批准计划内决定下一项工作和负责人，不扩展范围。\n批准范围：${p.decisions.find(d => d.planId === p.managedPlanId)?.text}\n任务及最新成果：${JSON.stringify(tasks.map(t => ({ id: t.id, name: t.name, role: t.role, status: t.status, report: t.report, rounds: t.rounds })))}\n当前可派发：${JSON.stringify(ready.map(t => ({ id: t.id, name: t.name, role: t.role, employeeId: t.employeeId })))}\n群成员：${JSON.stringify(this.members(p).map(e => ({ id: e.id, name: e.name, role: e.role, instructions: e.instructions, busy: this.store.activity.has(e.id) })))}\n输出 JSON {"kind":"dispatch","taskId":"可派发任务ID","employeeId":"同角色群成员ID","reason":"调度理由和当前进度"}；需用户决定时输出 {"kind":"decision","text":"问题、证据与建议"}。只能选择已批准的可派发任务；本版串行执行，不声称并行已启动。仅输出完整 JSON。`, signal);
    const choice = parseProposal(output);
    if (choice.kind === 'decision' && typeof choice.text === 'string') { this.approval(p, 'change', '产品经理请求协调决定', choice.text); p.status = 'awaiting_decision'; await this.save(); return null; }
    const t = ready.find(t => t.id === choice.taskId), e = this.members(p).find(e => e.id === choice.employeeId);
    if (choice.kind !== 'dispatch' || !t || !e || e.role !== t.role || typeof choice.reason !== 'string') throw new Error('产品经理调度结果无效，未派发任务');
    if (t.role === 'Reviewer' && tasks.some(x => x.role === '执行工程师' && x.employeeId === e.id)) throw new Error('Reviewer 必须独立于执行员工');
    t.employeeId = e.id; t.employeeName = e.name;
    this.message(p, '产品经理', `指派 ${e.name}：${t.name}\n${choice.reason}`, 'task', t.id); await this.save(); return t;
  }
  async coordinateReview(p, review, signal) {
    if (review.rounds >= p.taskLimits.reviewRounds) {
      review.status = 'blocked'; p.status = 'awaiting_decision';
      this.approval(p, 'change', 'Review 返工达到上限', review.report, { taskId: review.id }); await this.save(); return;
    }
    const ancestors = new Set();
    const collect = t => { for (const dep of t.dependencies) if (!ancestors.has(dep)) { ancestors.add(dep); collect(p.tasks.find(x => x.id === dep)); } }; collect(review);
    const candidates = p.tasks.filter(t => ancestors.has(t.id) && t.role === '执行工程师' && t.planId === p.managedPlanId);
    if (review.workflowVersion === 2) {
      signal?.throwIfAborted();
      const affected = new Set(candidates.map(t => t.id));
      let changed = true;
      while (changed) { changed = false; for (const t of p.tasks) if (t.planId === p.managedPlanId && !affected.has(t.id) && t.dependencies.some(d => affected.has(d))) { affected.add(t.id); changed = true; } }
      revision(p, this.store, '独立 Review 返工前');
      for (const t of p.tasks) if (affected.has(t.id)) { t.status = 'pending'; t.stage = '独立 Review 要求核查返工'; t.resumeContext = `独立 Review 反馈：${review.report}\n先核查本任务是否受影响，再修复并报告实际验证。`; }
      review.rounds++; for (const t of candidates) t.rounds++;
      delete p.reviewedHash;
      publish(p, this.store, review, 'rework', { targets: candidates.map(t => t.id), result: review.result }, candidates.map(t => t.employeeId));
      this.message(p, review.employeeName, `@${candidates.map(t => t.employeeName).join(' @')} Review 要求修改；按原任务序列核查返工后重新独立 Review。\n${review.report}`, 'task', review.id);
      await this.save(); return;
    }
    const output = await this.managerCall(p, `独立 Review 要求修改，由你协调批准范围内的返工。\nReview：${review.report}\n可返工实现任务：${JSON.stringify(candidates.map(t => ({ id: t.id, name: t.name, method: t.method, report: t.report })))}\n仅输出 JSON {"kind":"rework","taskId":"上述任务ID","reason":"具体修复要求与复查标准"}，若需重要方向变化输出 {"kind":"decision","text":"证据、建议、影响"}。不执行文件和命令。`, signal);
    const choice = parseProposal(output);
    if (choice.kind === 'decision' && typeof choice.text === 'string') { review.status = 'blocked'; p.status = 'awaiting_decision'; this.approval(p, 'change', 'Review 返工方案需要确认', choice.text, { taskId: review.id }); await this.save(); return; }
    const target = candidates.find(t => t.id === choice.taskId);
    if (choice.kind !== 'rework' || !target || typeof choice.reason !== 'string' || !choice.reason.trim()) throw new Error('产品经理返工安排无效，未重跑任务');
    const affected = new Set([target.id]); let changed = true;
    while (changed) { changed = false; for (const t of p.tasks) if (t.planId === p.managedPlanId && !affected.has(t.id) && t.dependencies.some(d => affected.has(d))) { affected.add(t.id); changed = true; } }
    for (const t of p.tasks) if (affected.has(t.id)) { t.status = 'pending'; t.stage = '产品经理安排返工'; }
    review.rounds++; target.rounds++; target.method += '\nReview 返工：' + this.store.redact(choice.reason);
    delete p.reviewedHash;
    this.message(p, '产品经理', `独立 Review 要求修改，安排 ${target.employeeName} 返工：${target.name}\n${choice.reason}\n修复后重新独立 Review。`, 'task', target.id); await this.save();
  }
  async startApproved(p, a) {
    if (a.kind === 'plan') validatePlan(a.plan, this.members(p));
    if (a.kind === 'start' && !p.tasks.some(t => !t.direct && t.status !== 'cancelled')) throw new Error('启动计划没有任务，请重新生成具体计划；不会执行空计划');
    if (this.active.has(p.id)) throw new Error('启动准备仍在进行，请等待完成');
    const controller = new AbortController(); this.active.set(p.id, controller);
    a.execution = { status: 'preparing', at: Date.now() }; p.status = 'blocked';
    try { await this.save();
      if (p.mode === 'code') p.git = await prepareWorkspace(p, this.store.dir);
      controller.signal.throwIfAborted();
      if (a.kind === 'plan' && p.managedPlanId !== a.plan.id) this.activatePlan(p, a);
      if (p.git?.recovered || p.workspaceNeedsVerification) {
        const current = await snapshot(p);
        controller.signal.throwIfAborted();
        if (!p.workspaceVerification || p.workspaceVerification.hash !== current.hash || p.workspaceVerification.sourceHead !== p.git.sourceHead) {
          a.execution = { status: 'awaiting_verification', at: Date.now() };
          for (const other of p.approvals) if (other.startupApprovalId === a.id && ['pending', 'deferred'].includes(other.status)) other.status = 'superseded';
          this.approval(p, 'continue', '已有工作区的核查计划待确认', '已有工作区和未提交成果已保留。批准后负责人先核对现有代码、已有改动和当前需求，再执行剩余工作并重新独立 Review。工作区基线：' + p.git.base + '；目标当前版本：' + p.git.sourceHead + (p.git.sourceAdvanced ? '。目标版本已推进，正式集成前还须核对版本差异；不会自动覆盖旧成果。' : '。') + '\n现有改动：\n' + current.status, { startupApprovalId: a.id, snapshot: current, sourceHead: p.git.sourceHead });
          p.status = 'awaiting_start'; await this.save(); return;
        }
      }
      a.execution = { status: 'started', at: Date.now() }; delete a.result;
      if (p.planningRequest && a.kind === 'plan') p.planningRequest.status = 'activated';
      p.status = 'running'; await this.save(); this.active.delete(p.id); this.run(p.id).catch(e => this.fail(p, e));
    } catch (error) {
      a.execution = { status: 'failed', error: this.store.redact(error.message), at: Date.now() };
      a.result = '计划已批准，启动执行失败：' + a.execution.error; if (!['paused', 'cancelled'].includes(p.status)) p.status = 'blocked';
      this.message(p, '系统', a.result + '\n解决原因后点击“继续执行”，接续此批准版本；无需重复批准原计划。');
      await this.save(); throw error;
    } finally { if (this.active.get(p.id) === controller) this.active.delete(p.id); }
  }
  async decide(pid, aid, action, note = '') {
    const p = this.project(pid), a = p.approvals.find(a => a.id === aid);
    if (this.directActive.has(pid)) throw new Error('直接工作仍在进行，请等待完成后处理审批');
    if (!a || !['pending', 'deferred'].includes(a.status)) throw new Error('该审批当前不能操作');
    if (!['approve', 'reject', 'supplement', 'defer'].includes(action)) throw new Error('未知审批动作');
    if (action === 'approve' && ['plan', 'start', 'change', 'continue', 'review', 'stage'].includes(a.kind)) {
      for (let i = 0; this.active.has(pid) && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 10));
      if (this.active.has(pid)) throw new Error('前一次执行尚未停止，请稍后确认');
    }
    if (action === 'approve' && a.kind === 'plan') validatePlan(a.plan, this.members(p));
    if (action === 'approve' && a.kind === 'start' && !p.tasks.some(t => !t.direct && t.status !== 'cancelled')) throw new Error('启动计划没有任务，请重新生成具体计划；不会执行空计划');
    if (action === 'approve' && ['stage', 'review'].includes(a.kind)) {
      const task = p.tasks.find(t => t.id === a.taskId);
      if (!task || task.versionId !== a.versionId || task.status !== 'review') throw new Error('成果版本或任务状态已变化，请重新准备审批');
    }
    if (action === 'approve' && a.startupApprovalId) {
      try {
        const startup = p.approvals.find(x => x.id === a.startupApprovalId && x.status === 'approved');
        if (!startup) throw new Error('原计划授权已失效，请重新确认具体计划');
        p.git = await prepareWorkspace(p, this.store.dir);
        const current = await snapshot(p);
        if (current.hash !== a.snapshot.hash || p.git.sourceHead !== a.sourceHead) throw new Error('工作区或目标版本已变化，核查审批已失效；请继续生成新的核查材料');
      } catch (error) {
        a.status = 'superseded'; a.result = this.store.redact(error.message); p.status = 'blocked'; await this.save(); throw error;
      }
    }
    a.note = this.store.redact(note); a.decidedAt = Date.now();
    a.status = { approve: 'approved', reject: 'rejected', supplement: 'needs_info', defer: 'deferred' }[action];
    this.message(p, '你', `${a.title}：${{ approve: '批准', reject: '拒绝', supplement: '要求补充', defer: '暂缓' }[action]}${note ? '\n' + note : ''}`, 'user');
    if (action !== 'approve') {
      if (action === 'supplement' || action === 'reject') { p.status = 'paused'; this.message(p, '产品经理', '已记录意见。请更新任务方案或补充材料，再生成新的审批；旧决定不会用于新方案。'); }
      await this.save(); return;
    }
    if (a.kind === 'plan' || a.kind === 'start' || a.kind === 'change' || a.kind === 'continue') {
      if (['plan', 'start'].includes(a.kind)) return this.startApproved(p, a);
      if (a.startupApprovalId) {
        const startup = p.approvals.find(x => x.id === a.startupApprovalId && x.status === 'approved');
        if (!startup) throw new Error('原计划授权已失效，请重新确认具体计划');
        p.git = await prepareWorkspace(p, this.store.dir);
        const current = await snapshot(p);
        if (current.hash !== a.snapshot.hash || p.git.sourceHead !== a.sourceHead) {
          a.status = 'superseded'; p.status = 'blocked'; await this.save();
          throw new Error('工作区或目标版本已变化，核查审批已失效；请继续生成新的核查材料');
        }
        p.workspaceVerification = { hash: current.hash, sourceHead: a.sourceHead, approvalId: a.id };
        for (const t of p.tasks) if (!t.direct && t.status === 'pending') t.resumeContext = this.recoveryContext(t) + '\n已有工作区核查：先读取现有代码与未提交成果，核对当前需求。工作区基线 ' + p.git.base + '，目标版本 ' + p.git.sourceHead + '。不要把旧成果视为已完成或已 Review；本次重新核查。';
        delete p.workspaceNeedsVerification;
        return this.startApproved(p, startup);
      }
      if (a.kind === 'change') {
        p.decisions.push({ id: id(), text: a.body, scope: 'project', at: Date.now() });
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
  async fail(p, error) { if (!['paused', 'cancelled', 'awaiting_decision'].includes(p.status)) p.status = 'blocked'; this.message(p, '产品经理', `执行停止：${error.message}\n已保存当前状态。解决额度、接入或其他问题后，发送“继续”或点击“继续执行”接续当前任务。`); await this.save(); }
  updateReport(p, t, report) {
    t.history.push({ at: Date.now(), report: t.report, status: t.status });
    t.report = this.store.redact(report); t.updatedAt = Date.now();
  }
  async agreeContract(p, t, e, connection, signal) {
    if (t.contract?.agreed) return; // Preserve an already agreed contract on task recovery.
    const next = p.tasks.filter(x => x.planId === t.planId && x.dependencies.includes(t.id));
    const groups = new Map();
    for (const task of next) if (task.employeeId !== e.id) {
      if (!groups.has(task.employeeId)) groups.set(task.employeeId, []);
      groups.get(task.employeeId).push(task);
    }
    const contract = compactContract();
    t.contract = { ...contract, id: id(), agreed: false, confirmations: [], at: Date.now() };
    publish(p, this.store, t, 'contract_proposed', contract, [...groups.keys()]); await this.save();
    for (const [employeeId, downstream] of groups) {
      const receiver = this.members(p).find(x => x.id === employeeId), c = this.connection(receiver);
      if (c.type !== 'api') p.usage.calls++;
      const reply = parseProposal(await this.invoke(receiver, c, '交付格式确认：只确认输入格式，不执行任务。\n上游：' + JSON.stringify({ key: t.key, goal: t.goal, acceptance: t.acceptance }) + '\n你负责的直接下游：' + JSON.stringify(downstream.map(x => ({ key: x.key, goal: x.goal, acceptance: x.acceptance }))) + '\n固定八字段：' + JSON.stringify(contract.fields) + '\n只输出 JSON {"kind":"contract_ack","accepted":true,"reason":"简短确认"}；不重复解释字段，无法接收则 accepted=false。', { projectId: p.id, taskId: downstream[0].id, kind: 'contract', cwd: p.git?.workspace ?? p.directory, signal, timeoutMs: p.taskLimits.executionMinutes * 60000 }));
      signal.throwIfAborted();
      if (reply.kind !== 'contract_ack' || typeof reply.accepted !== 'boolean' || typeof reply.reason !== 'string') throw new Error('下游未返回有效的格式确认，尚未执行任务');
      t.contract.confirmations.push({ employeeId, taskId: downstream[0].id, taskIds: downstream.map(x => x.id), accepted: reply.accepted, reason: this.store.redact(reply.reason), at: Date.now() });
      publish(p, this.store, downstream[0], 'contract_ack', reply, [e.id]); await this.save();
      if (!reply.accepted) { this.message(p, receiver.name, '@' + e.name + ' 无法接收交付格式：' + reply.reason.slice(0, 300), 'contract', t.id); throw new Error('下游拒绝交付格式，需调整后继续；尚未执行任务'); }
    }
    t.contract.agreed = true; publish(p, this.store, t, 'contract_agreed', t.contract, [...groups.keys()]); await this.save();
  }
  async rollbackWorkflow(p, revisionId) {
    if (this.active.has(p.id) || this.directActive.has(p.id) || [...this.store.activity.values()].some(x => x.projectId === p.id)) throw new Error('请先暂停并等待所有调用停止，再回滚记录');
    if (['completed', 'cancelled'].includes(p.status)) throw new Error('已结束项目不能回滚');
    const target = board(p).revisions.find(x => x.id === revisionId);
    if (!target) throw new Error('记录版本不存在');
    revision(p, this.store, '回滚前保存当前记录');
    const data = structuredClone(target.data);
    // This restores orchestration records only. File and Git side effects are never undone here.
    const currentTasks = p.tasks;
    p.tasks = data.tasks; p.artifacts = data.artifacts; p.managedPlanId = data.managedPlanId; p.decisions = data.decisions;
    for (const t of p.tasks) {
      const current = currentTasks.find(x => x.id === t.id);
      if (current) { t.fileOperations = current.fileOperations; t.versions = current.versions; t.history = current.history; t.liveOutput = current.liveOutput; }
    }
    for (const t of currentTasks) if (!p.tasks.some(x => x.id === t.id)) p.tasks.push({ ...t, status: 'cancelled', stage: '记录回滚后保留的任务历史' });
    for (const t of p.tasks) if (t.managed && t.status !== 'cancelled') { t.status = 'pending'; t.stage = '记录已回滚；文件未回滚，须核查后重新执行与 Review'; t.resumeContext = this.recoveryContext(t); }
    for (const a of p.approvals) if (['pending', 'deferred', 'approved'].includes(a.status)) a.status = 'superseded';
    delete p.reviewedHash; delete p.lastHandoffTaskId; delete p.resumeTaskId;
    p.status = 'awaiting_start';
    publish(p, this.store, null, 'workflow_rollback', { revisionId, filesRestored: false });
    this.approval(p, 'continue', '记录回滚后的核查计划待确认', '已恢复任务记录，文件与 Git 保持当前实际状态。批准后各负责人先核对文件和已有操作，再按恢复的任务序列执行，重新独立 Review、具体版本提交审批和最终验收。');
    this.message(p, '产品经理', '记录版本已回滚并保留全部历史。文件未回滚，已暂停并等待核查计划确认。'); await this.save();
  }
  async run(pid) {
    if (this.active.has(pid) || this.directActive.has(pid)) throw new Error('项目已在执行');
    const p = this.project(pid), controller = new AbortController();
    this.active.set(pid, controller);
    try {
      while (p.status === 'running' && !controller.signal.aborted) {
        const workflowTasks = p.managedPlanId ? p.tasks.filter(t => t.planId === p.managedPlanId) : p.tasks.filter(t => !t.direct);
        const ready = workflowTasks.filter(t => t.status === 'pending' && t.dependencies.every(dep => p.tasks.find(x => x.id === dep)?.status === 'done'));
        const resumeTask = ready.find(t => t.id === p.resumeTaskId);
        const t = resumeTask?.workflowVersion === 2 ? await this.dispatch(p, [resumeTask], controller.signal) : resumeTask ?? (p.managedPlanId && ready.length ? await this.dispatch(p, ready, controller.signal) : ready[0]);
        if (controller.signal.aborted || p.status !== 'running') break;
        if (!t) {
          if (workflowTasks.every(t => t.status === 'done')) {
            p.status = p.mode === 'code' ? 'awaiting_submission' : 'awaiting_acceptance';
            if (p.mode === 'code') this.message(p, '交付负责人', '成果已准备。请核查后点击“准备提交审批”，固定差异版本供你审批。');
            else this.acceptance(p);
            await this.save();
          }
          else if (p.status === 'running') { p.status = 'blocked'; this.message(p, '产品经理', '任务序列没有可执行项，前置任务尚未完成；记录已保留。'); await this.save(); }
          break;
        }
        if (p.limits.calls !== null && p.usage.calls >= p.limits.calls) {
          p.status = 'blocked'; this.message(p, '产品经理', '调用预算已达到上限。成果已保存，请修改限制后明确继续。'); await this.save(); break;
        }
        const e = this.store.state.employees.find(e => e.id === t.employeeId), connection = this.connection(e);
        const busy = this.store.activity.has(e.id) || this.store.state.projects.some(other => other.id !== p.id && other.tasks.some(x => x.employeeId === e.id && x.status === 'running'));
        if (busy) { p.status = 'paused'; this.message(p, '产品经理', `${e.name} 正在其他项目工作，本项目已排队等待。请在其完成后继续。`); await this.save(); break; }
        t.status = 'running'; const start = Date.now(); let lastProgress = start, raw = '', openingMessage;
        if (t.workflowVersion === 2) { revision(p, this.store, `${t.name} 执行前`); publish(p, this.store, t, 'task_started', { name: t.name, status: t.status }); }
        this.updateReport(p, t, `任务理解：${t.goal}\n实现方式：${t.method || '由执行人说明，产品经理不规定技术实现'}\n当前：准备执行；尚无已验证成果。`);
        if (t.workflowVersion !== 2) this.message(p, e.name, `${t.name} 开始。\n${t.method}`, 'task', t.id); await this.save();
        const timer = setInterval(() => {
          if (Date.now() - lastProgress > p.taskLimits.idleMinutes * 60000) { controller.abort(); return; }
          this.updateReport(p, t, `${t.report.split('\n最近状态：')[0]}\n最近状态：执行仍在进行，${raw ? '已有工具输出，尚未判定完成' : '没有新的可验证进展'}。`);
          if (t.workflowVersion === 2) publish(p, this.store, t, 'progress', { status: t.status, output: raw.slice(-2000), lastOutputAt: lastProgress });
          this.save().catch(() => {});
        }, Math.max(5, this.store.state.settings.reportSeconds) * 1000);
        let output;
        const reviewStart = t.role === 'Reviewer' && p.git ? (await snapshot(p)).hash : null;
        try {
          if (t.workflowVersion === 2) {
            await this.agreeContract(p, t, e, connection, controller.signal);
            const recipients = [...new Set(p.tasks.filter(x => x.planId === t.planId && x.dependencies.includes(t.id) && x.employeeId !== e.id).map(x => x.employeeName))];
            this.message(p, e.name, (recipients.map(x => '@' + x).join(' ') || '') + ' ' + t.name + ' 开工。交付采用固定八字段：任务、状态、摘要、实现、成果、证据、问题、Review。' + (t.contract.confirmations.length ? '下游已确认。' : '同一负责人无需自我确认。') + '\n任务目标：' + t.goal.slice(0, 300) + '\n实现方向以实际执行输出为准，详细记录见任务黑板。', 'task', t.id); await this.save();
            openingMessage = p.messages.at(-1);
          }
          const upstream = p.tasks.filter(x => t.dependencies.includes(x.id)).map(x => `${x.name}\n${x.report}`).join('\n');
          const prompt = `项目：${p.name}\n目标：${p.goal}\n角色：${e.role}，${e.name}\n规范：${e.instructions}\n任务：${t.name}\n实现方式：${t.method}\n生效决定：${p.decisions.map(d => d.text).join('\n')}\n项目知识：${p.knowledge.map(k => k.text).join('\n')}\n员工经验：${e.knowledge.map(k => k.text).join('\n')}\n上游交接：${upstream}\n重要：不得 commit、merge、push、部署或修改主目录；代码模式只能在给定工作区修改文件。重要方案变更输出 REQUEST_DECISION，并说明建议与影响；不要继续扩大范围。Reviewer 最后一行输出 REVIEW_PASS 或 REVIEW_CHANGES 或 REVIEW_BLOCKED，附可核实证据。报告包含方法、依据、进度、验证、问题、下一步。API 提供 read／bash／edit／write 和辅助目录浏览。执行工程师可读写并执行 Bash，Reviewer 与交付负责人可运行验证命令但不得修改源码；产品经理和架构师仅读取。必须实际执行测试后根据退出码与输出汇报。`;
          if (connection.type !== 'api') p.usage.calls++;
          const taskPrompt = t.workflowVersion === 2 ? `项目：${p.name}\n角色：${e.role}，${e.name}\n规范：${e.instructions}\n当前任务上下文：${JSON.stringify(taskContext(p, t, e))}\n约定输出格式：${JSON.stringify(t.contract.fields)}\n只处理本任务；你自行决定实现方法，先说明方向再使用工具，重要范围或方向变化以 status=blocked 和 issues 提出 REQUEST_DECISION。不得 commit、merge、push、部署，代码模式只在工作区执行。Reviewer 只检查和运行验证，不修改源码，review 返回 REVIEW_PASS、REVIEW_CHANGES 或 REVIEW_BLOCKED；其他角色 review 为空字符串。每次验证依据真实工具结果。验证通过且文件没有新变化时停止重复检查。${t.contract.compact ? '使用固定八字段，summary 最多600字符，implementation 最多1600字符，数组最多12条且每条最多600字符；详细证据放成果文件并引用路径，不扩展字段。' : '保持本任务已确认的旧交付字段，不增加字段；各字段只给简短结论和成果路径，避免重复全文。'}完成时只返回符合约定字段的完整 JSON，taskKey=${t.key}，status 为 completed、blocked 或 changes；不得输出额外字段或用说明代替 JSON。` : prompt + `\n本任务具体目标：${t.goal}\n验收标准：${t.acceptance ?? '见已批准方案'}\n${t.resumeContext ?? ''}\n${t.managed ? '本任务已由用户批准计划、产品经理派发，按方案直接执行并实际交付，不要仅给建议或再次要求常规开工确认。' : ''}`;
          output = await this.invoke(e, connection, taskPrompt, {
            projectId: p.id, taskId: t.id, kind: 'task',
            cwd: p.git?.workspace ?? p.directory, signal: controller.signal,
            localFiles: connection.type === 'api', writable: t.role === '执行工程师', commands: ['执行工程师', 'Reviewer', '交付负责人'].includes(t.role),
            timeoutMs: p.taskLimits.executionMinutes * 60000,
            onPhase: (phase) => {
              if (phase === 'tool' && openingMessage && !openingMessage.directionShown && raw.trim() && !raw.trim().startsWith('{')) {
                openingMessage.text += '\n执行人说明：' + raw.slice(0, 600); openingMessage.directionShown = true;
              }
            },
            onContextCompacted: details => { if (t.workflowVersion === 2) publish(p, this.store, t, 'context_compacted', details); },
            onProgress: chunk => { lastProgress = Date.now(); raw = (raw + this.store.redact(chunk)).slice(-16000); t.liveOutput = raw; },
          });
          if (t.workflowVersion === 2) {
            t.rawResult = this.store.redact(output); await this.save();
            let result;
            for (let attempt = 0; ; attempt++) {
              try { result = validateTaskResult(parseProposal(output), t); break; }
              catch (error) {
                t.outputErrors ??= []; t.outputErrors.push({ at: Date.now(), error: this.store.redact(error.message), raw: this.store.redact(output) }); await this.save();
                if (attempt >= Math.min(2, p.taskLimits.retries ?? 2)) throw error;
                if (connection.type !== 'api') p.usage.calls++;
                output = await this.invoke(e, connection, `修正本任务的交付 JSON 格式，不执行工具、不重新修改文件或运行命令，不补造证据。只返回摘要，详细内容引用成果文件；总输出不超过 12000 字符。\n任务：${t.key}\n约定字段：${JSON.stringify(t.contract.fields)}\n校验错误：${error.message}\n上次实际输出：${this.store.redact(output).slice(0, 24000)}\n保持原结果事实，仅修正格式；无法证明完成时 status=blocked，并在 issues 说明。只输出完整 JSON。`, { projectId: p.id, taskId: t.id, signal: controller.signal, kind: 'format_repair', cwd: p.git?.workspace ?? p.directory, timeoutMs: p.taskLimits.executionMinutes * 60000 });
                controller.signal.throwIfAborted(); t.rawResult = this.store.redact(output); await this.save();
              }
            }
            t.result = JSON.parse(this.store.redact(result)); t.method = t.result.implementation;
            output = JSON.stringify(t.result, null, 2) + (t.role === 'Reviewer' ? '\n' + t.result.review : '');
            publish(p, this.store, t, 'task_result', t.result, p.tasks.filter(x => x.dependencies.includes(t.id)).map(x => x.employeeId));
            if (result.status === 'blocked') output += '\nREQUEST_DECISION';
          }
        } finally { clearInterval(timer); p.usage.executionMs += Date.now() - start; }
        if (controller.signal.aborted) throw new Error('执行已停止；请核查状态后继续');
        const version = { id: id(), text: this.store.redact(output), at: Date.now(), provider: connection.type };
        delete t.resumeContext;
        if (p.resumeTaskId === t.id) delete p.resumeTaskId;
        t.versions.push(version); t.versionId = version.id; this.updateReport(p, t, version.text);
        p.artifacts.push({ id: id(), taskId: t.id, name: t.name, versionId: version.id, text: version.text, at: Date.now() });
        if (output.includes('REQUEST_DECISION')) {
          t.status = 'blocked'; p.status = 'awaiting_decision';
          this.approval(p, 'change', '实现方向需要确认', version.text, { taskId: t.id });
          // The user edits or requeues the blocked task after reviewing the suggestion.
          await this.save(); break;
        }
        if (!t.managed && ['产品经理', '架构师'].includes(t.role)) {
          t.status = 'review'; p.status = 'awaiting_decision';
          this.approval(p, 'stage', `${t.role === '产品经理' ? '详细需求与验收标准' : '架构与实现方案'}待确认`, `${version.text}\n确认本版本后才推进下一阶段。`, { taskId: t.id, versionId: t.versionId });
          await this.save(); break;
        }
        if (t.role === 'Reviewer') {
          if (p.git) {
            const reviewEnd = (await snapshot(p)).hash;
            if (reviewStart !== reviewEnd) throw new Error('Review 期间成果发生变化，需要重新 Review');
            if (!t.managed || /(?:^|\n)REVIEW_PASS\s*$/.test(output)) p.reviewedHash = reviewEnd;
          }
          if (t.managed) {
            if (/(?:^|\n)REVIEW_CHANGES\s*$/.test(output)) { await this.coordinateReview(p, t, controller.signal); continue; }
            if (!/(?:^|\n)REVIEW_PASS\s*$/.test(output)) {
              t.status = 'blocked'; p.status = 'awaiting_decision';
              this.approval(p, 'change', '独立 Review 被阻塞或结论不明确', version.text, { taskId: t.id }); await this.save(); break;
            }
            t.stage = 'Reviewer 报告通过；具体版本待提交审批';
            if (t.workflowVersion !== 2) this.message(p, e.name, '独立 Reviewer 报告通过，继续交付准备。Review 报告和验证记录保留供用户核查。', 'task', t.id);
          } else {
          t.status = 'review'; p.status = 'awaiting_review';
          this.approval(p, 'review', '请核查独立 Review 结论', `${version.text}\n用户核查后可批准继续；存在问题时使用返工。`, { taskId: t.id, versionId: t.versionId });
          // MVP requires human validation of reviewer output, never trusts a model token as proof.
          await this.save(); break;
          }
        }
        t.status = 'done';
        if (t.workflowVersion === 2) {
          p.lastHandoffTaskId = t.id;
          publish(p, this.store, t, 'task_completed', { versionId: t.versionId, result: t.result }); revision(p, this.store, t.name + ' 执行完成');
          const next = workflowTasks.find(x => x.status === 'pending' && x.dependencies.every(d => p.tasks.find(a => a.id === d)?.status === 'done'));
          this.message(p, e.name, t.name + ' 完成：' + t.result.summary.slice(0, 400) + '\n成果版本 ' + t.versionId.slice(0, 8) + '，详细证据见任务黑板。' + (next ? '\n@' + next.employeeName + ' 接续：' + next.name : '\n当前任务序列结束，等待交付审批或验收。'), 'task', t.id);
        } else this.message(p, e.name, t.name + ' 阶段成果已生成，可在任务卡片查看。', 'task', t.id);
        await this.save();
      }
    } finally {
      this.active.delete(pid);
      for (const t of p.tasks) if (t.status === 'running') { t.status = 'blocked'; p.resumeTaskId = t.id; }
      await this.save();
    }
  }
  async pause(p, cancel = false) {
    p.status = cancel ? 'cancelled' : 'paused'; this.active.get(p.id)?.abort();
    for (const activity of this.store.activity.values()) if (activity.projectId === p.id) { activity.phase = 'stopping'; activity.controller.abort(); }
    this.message(p, '系统', cancel ? '已请求取消。正在执行的操作会尝试停止，成果和记录保留。' : '已请求暂停。正在执行的操作会尝试停止，请核查实际任务状态。'); await this.save();
  }
  recoveryContext(t) {
    return '接续当前任务：先读取现有文件，核对下列已保存进度与命令结果，再完成剩余工作。不要重复已成功的修改；命令或外部操作结果不明时先核查，不盲目重跑。不恢复原模型或 Harness 会话，本次使用摘要新建调用。\n已保存进度：' + this.store.redact(JSON.stringify({ previous: t.resumeContext, report: t.report, history: t.history.slice(-3), output: t.liveOutput, versions: t.versions.slice(-2), operations: (t.fileOperations ?? []).filter(o => !o.undone).map(o => ({ cwd: o.cwd, changes: o.changes.map(c => ({ path: c.path })), shellRuns: o.shellRuns })) })).slice(-24000);
  }
  async resume(p, employeeId, taskId) {
    if (this.active.has(p.id) || this.directActive.has(p.id) || [...this.store.activity.values()].some(a => a.projectId === p.id)) throw new Error('停止尚未完成，请稍后再继续');
    if (['cancelled', 'completed'].includes(p.status)) throw new Error('项目已经结束，不能继续');
    const selectedTask = taskId ? p.tasks.find(t => t.id === taskId) : undefined;
    if (taskId && (!selectedTask || selectedTask.status !== 'blocked' || (employeeId && selectedTask.employeeId !== employeeId) || (!selectedTask.direct && p.managedPlanId && selectedTask.planId !== p.managedPlanId))) throw new Error('该任务已变化或不属于当前计划，请刷新后再继续');
    const direct = p.tasks.filter(t => t.direct && t.status === 'blocked' && (!employeeId || t.employeeId === employeeId) && (!taskId || t.id === taskId));
    if (direct.length > 1) throw new Error('有多个直接任务待继续，请点击对应任务的“继续执行”按钮或 @ 对应员工');
    if (direct.length === 1) {
      const t = direct[0], e = this.store.state.employees.find(e => e.id === t.employeeId);
      if (p.limits.calls !== null && p.usage.calls >= p.limits.calls) throw new Error('调用预算已达到上限，请调整限制后继续');
      this.connection(e); t.resumeContext = this.recoveryContext(t);
      this.message(p, '系统', `接续当前任务：${t.name}。保留已有成果，先核对进度再完成剩余工作。`, 'event', t.id);
      return this.directWork(p, e, t.goal, t);
    }
    if (p.needsReplan) throw new Error('任务或审批已删除，请重新发送需求并批准新计划');
    if (employeeId && !selectedTask) {
      const task = p.tasks.find(t => !t.direct && t.status === 'blocked' && t.employeeId === employeeId && (!p.managedPlanId || t.planId === p.managedPlanId));
      if (!task) throw new Error('该员工没有可继续的失败任务');
      p.resumeTaskId = task.id;
    }
    if (p.approvals.some(a => a.startupApprovalId && ['pending', 'deferred'].includes(a.status))) throw new Error('已有工作区核查计划待确认，请先处理对应审批');
    if (!['paused', 'blocked'].includes(p.status)) throw new Error('当前项目不能直接恢复');
    if (p.approvals.some(a => ['pending', 'deferred'].includes(a.status) && !['continue', 'memory', 'start'].includes(a.kind))) throw new Error('有方案、Review、提交或验收待确认，请先处理对应审批');
    const startup = p.approvals.slice().reverse().find(a => ['plan', 'start'].includes(a.kind) && a.status === 'approved' && ['failed', 'preparing', 'awaiting_verification'].includes(a.execution?.status));
    if (startup) return this.startApproved(p, startup);
    if (p.planningRequest && ['failed', 'stopped', 'running'].includes(p.planningRequest.status)) return this.managerMessage(p, p.planningRequest.text);
    if (p.tasks.some(t => !this.store.state.employees.some(e => e.id === t.employeeId) && !['done', 'cancelled'].includes(t.status))) throw new Error('请先为负责人已删除的任务分配员工');
    if (!p.approvals.some(a => ['start', 'plan'].includes(a.kind) && a.status === 'approved')) {
      if (!p.tasks.some(t => !t.direct && !['done', 'cancelled'].includes(t.status))) {
        if (p.planningRequest?.text) return this.managerMessage(p, p.planningRequest.text);
        throw new Error('没有可恢复的具体任务计划，请发送需求生成计划');
      }
      this.approval(p, 'start', '更新后的项目启动计划待确认', `目标：${p.goal}\n团队：${p.employeeIds.map(id => this.store.state.employees.find(e => e.id === id)?.name).filter(Boolean).join('、')}\n任务与实现方式：\n${p.tasks.map(t => `${t.name}：${t.method}`).join('\n')}\n批准后按更新后的负责人执行；成果版本与提交仍分别审批。`);
      for (const t of p.tasks) if (t.status === 'blocked') t.status = 'pending';
      p.status = 'awaiting_start'; await this.save(); return;
    }
    if (p.tasks.some(t => t.status === 'review')) throw new Error('有阶段方案或 Review 待确认，请先处理审批；要求补充后使用返工重新生成成果');
    if (p.mode === 'code' && !p.git) throw new Error('隔离工作区尚未建立，请先核查启动失败原因');
    if (p.approvals.some(a => a.kind === 'submit' && ['failed', 'executing'].includes(a.status))) throw new Error('提交结果需要核查，请准备新的具体版本审批，不能直接重试提交');
    if (p.limits.calls !== null && p.usage.calls >= p.limits.calls) throw new Error('调用预算已达到上限，请调整限制后继续');
    if (selectedTask) p.resumeTaskId = selectedTask.id;
    for (const t of p.tasks) if (!t.direct && t.status === 'blocked') { t.resumeContext = this.recoveryContext(t); t.status = 'pending'; }
    for (const a of p.approvals) if (a.kind === 'continue' && ['pending', 'deferred'].includes(a.status)) a.status = 'superseded';
    this.message(p, '产品经理', '已收到继续指令，接续已批准计划中的未完成任务；先核对现有成果和上次操作记录。');
    p.status = 'running'; await this.save(); this.run(p.id).catch(e => this.fail(p, e));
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
    if (p.needsReplan) throw new Error('工作流记录已删除，请重新规划、执行并完成独立 Review 后提交');
    if (this.active.has(p.id) || this.directActive.has(p.id) || !p.tasks.every(t => ['done', 'cancelled'].includes(t.status)) || p.mode !== 'code') throw new Error('需完成全部任务与 Review，且为代码模式');
    if (p.managedPlanId && !p.reviewedHash) throw new Error('缺少当前成果的独立 Review 版本，请重新 Review');
    const snap = await snapshot(p);
    if (p.reviewedHash && p.reviewedHash !== snap.hash) throw new Error('文件已偏离独立 Review 版本，请重新 Review');
    if (!snap.status.trim()) throw new Error('工作区没有代码改动，不能准备代码提交。请查看文本成果或使用方案模式。');
    for (const a of p.approvals) if (a.kind === 'submit' && a.status === 'pending') a.status = 'superseded';
    this.approval(p, 'submit', '批准固定版本的本地提交与集成', `动作：在隔离分支 Git commit，并 fast-forward 集成到 ${p.git.branch}；不推送、不部署。\n版本哈希：${snap.hash}\n文件：\n${snap.status}\n未追踪文件：${snap.files.map(f => f.name).join(', ')}\n差异详情在审批卡片展开查看。`, { snapshot: snap });
    p.status = 'awaiting_submission'; await this.save();
  }
}

import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { recoverStartupApproval } from './startup-recovery.js';

export const id = () => randomUUID();
export const roles = ['产品经理', '架构师', '执行工程师', 'Reviewer', '交付负责人'];
export const taskDefaults = { executionMinutes: 60, idleMinutes: 15, retries: 2, reviewRounds: 3 };
export class Store {
  constructor(dir) { this.dir = resolve(dir); this.tail = Promise.resolve(); this.activity = new Map(); }
  async init() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    this.state = await this.read('state.json', null);
    this.secrets = await this.read('secrets.local.json', {});
    if (!this.state) {
      this.state = { schemaVersion: 1, connections: [], employees: roles.map((role, i) => ({ id: id(), name: ['林策', '顾衡', '陈砚', '周审', '许交'][i], role, connectionId: null, instructions: '', maxConcurrent: 1, knowledge: [] })), projects: [], presets: [], settings: { ...taskDefaults, reportSeconds: 30 } };
      this.state.presets.push({ id: id(), name: '我的开发团队', employeeIds: this.state.employees.map(e => e.id) });
    }
    // The local demo connection was removed; drop it from existing data and unbind employees that referenced it.
    this.state.connections ??= [];
    const demoIds = new Set(this.state.connections.filter(c => c.type === 'demo').map(c => c.id).concat('demo'));
    if (this.state.connections.some(c => c.type === 'demo')) this.state.connections = this.state.connections.filter(c => c.type !== 'demo');
    for (const e of this.state.employees) if (demoIds.has(e.connectionId)) e.connectionId = null;
    this.state.employeeChats ??= {};
    this.state.modelUsage ??= [];
    for (const c of this.state.connections) if (c.type === 'api') c.capabilities = ['文本生成', '本地读取／目录浏览（工作台工具）', '本地写入／精确编辑（任务授权）', 'Bash 命令／测试（本机权限，任务授权）'];
    for (const record of this.state.modelUsage) if (record.status === 'running') {
      record.status = 'interrupted'; record.finishedAt = Date.now();
    }
    for (const p of this.state.projects) {
      if (recoverStartupApproval(p)) p.messages.push({ id: id(), actor: '系统', type: 'event', text: '已核对并恢复原具体计划的批准记录。此前失败发生在工作区准备，任务尚未派发；空启动审批已失效。点击继续执行将核查现有工作区，保留旧成果，并等待工作区核查确认。', at: Date.now() });
      for (const t of p.tasks) for (const o of t.fileOperations ?? []) for (const run of o.shellRuns ?? []) if (run.status === 'running') { run.status = 'interrupted'; run.finishedAt = Date.now(); }
      for (const t of p.tasks) if (t.direct && t.status === 'running') { t.status = 'blocked'; t.stage = '程序中断，可继续当前任务；先核对已保存改动'; }
      if (p.status === 'running' || p.status === 'planning') {
        p.status = 'paused';
        p.messages.push({ id: id(), actor: '系统', type: 'event', text: '程序已恢复。上次执行状态需要核对；不会自动重跑或重复提交。', at: Date.now() });
        for (const t of p.tasks) if (t.status === 'running') { t.status = 'blocked'; if (!t.direct) p.resumeTaskId = t.id; }
      }
      for (const a of p.approvals) if (a.status === 'executing') { a.status = 'failed'; a.result = '程序中断。请先核对仓库状态，再准备新的审批。'; }
    }
    await this.save(); return this;
  }
  async read(name, fallback) {
    try { return JSON.parse(await readFile(join(this.dir, name), 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return fallback; throw new Error(`本地数据 ${name} 损坏，请从备份恢复。`); }
  }
  save() {
    const payloads = [['state.json', JSON.stringify(this.state, null, 2)], ['secrets.local.json', JSON.stringify(this.secrets, null, 2)]];
    this.tail = this.tail.catch(() => {}).then(async () => {
      for (const [name, body] of payloads) {
        const temp = join(this.dir, name + '.tmp');
        await writeFile(temp, body, { mode: 0o600 });
        await rename(temp, join(this.dir, name));
      }
    });
    return this.tail;
  }
  redact(value) {
    let text = typeof value === 'string' ? value : JSON.stringify(value);
    for (const key of Object.values(this.secrets).filter(Boolean).sort((a, b) => b.length - a.length)) text = text.split(key).join('[密钥已隐藏]');
    return text.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[密钥已隐藏]');
  }
  publicState() {
    const state = JSON.parse(this.redact(this.state));
    state.connections = state.connections.map(c => ({ ...c, hasKey: Boolean(this.secrets[c.id]) }));
    state.activity = [...this.activity.values()].map(({ controller, ...activity }) => activity);
    delete state.deletedEmployees;
    delete state.deletedProjects;
    return state;
  }
}

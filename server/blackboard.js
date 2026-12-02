import { randomUUID } from 'node:crypto';

export const resultFields = [
  { name: 'taskKey', type: 'string' }, { name: 'status', type: 'string' },
  { name: 'summary', type: 'string' }, { name: 'implementation', type: 'string' },
  { name: 'artifacts', type: 'string[]' }, { name: 'evidence', type: 'string[]' },
  { name: 'issues', type: 'string[]' }, { name: 'review', type: 'string' }
];
export function validateContract(value) {
  if (value?.kind !== 'contract' || !Array.isArray(value.fields) || value.fields.length > 24) throw new Error('交付格式须为 kind=contract 和 fields 列表');
  const names = new Set();
  for (const f of value.fields) {
    if (!f || !/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(f.name) || names.has(f.name) || !['string', 'string[]'].includes(f.type)) throw new Error('交付字段名称或类型无效');
    names.add(f.name);
  }
  for (const f of resultFields) if (!value.fields.some(x => x.name === f.name && x.type === f.type)) throw new Error(`交付格式缺少必填字段 ${f.name}:${f.type}`);
  return { kind: 'contract', fields: value.fields.map(f => ({ name: f.name, type: f.type })) };
}
export const compactContract = () => ({ kind: 'contract', fields: resultFields.map(x => ({ ...x })), compact: true });
export function validateTaskResult(value, task) {
  const fields = task.contract?.fields ?? resultFields;
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('任务结果须为 JSON 对象');
  for (const f of fields) {
    if (f.type === 'string' ? typeof value[f.name] !== 'string' : !Array.isArray(value[f.name]) || value[f.name].some(x => typeof x !== 'string')) throw new Error(`任务输出字段 ${f.name} 必须为 ${f.type}`);
  }
  if (Object.keys(value).some(k => !fields.some(f => f.name === k))) throw new Error('任务输出包含未约定字段');
  if (task.contract?.compact) {
    if (value.summary?.length > 600 || value.implementation?.length > 1600 || JSON.stringify(value).length > 12000) throw new Error('交付内容过长，请将详细证据放入项目文件，只返回摘要和成果路径');
    for (const name of ['artifacts', 'evidence', 'issues']) if (value[name]?.length > 12 || value[name]?.some(x => x.length > 600)) throw new Error(`${name} 最多 12 条，每条最多 600 字符；详细内容放入成果文件`);
  }
  if (value.taskKey !== task.key || !['completed', 'blocked', 'changes'].includes(value.status) || !value.summary.trim() || !value.implementation.trim()) throw new Error('任务标识、状态、摘要或实际实现说明无效');
  if (task.role === 'Reviewer' && !['REVIEW_PASS', 'REVIEW_CHANGES', 'REVIEW_BLOCKED'].includes(value.review)) throw new Error('Reviewer 必须返回明确的 review 结论');
  if (task.role !== 'Reviewer' && value.review !== '') throw new Error('只有独立 Reviewer 可以给出 review 结论');
  if (task.role !== 'Reviewer' && value.status === 'changes') throw new Error('执行人需要决策时使用 blocked，不能自行触发 Review 返工');
  if (task.role === 'Reviewer' && ((value.review === 'REVIEW_PASS') !== (value.status === 'completed') || value.review === 'REVIEW_CHANGES' && value.status !== 'changes')) throw new Error('Review 结论与任务状态不一致');
  return value;
}
export function board(p) { return p.blackboard ??= { version: 1, events: [], revisions: [] }; }
export function publish(p, store, task, kind, content, recipients = []) {
  const event = { id: randomUUID(), sequence: board(p).events.length + 1, planId: task?.planId ?? p.managedPlanId ?? null, taskId: task?.id ?? null, actorId: task?.employeeId ?? null, causeBy: kind, sendTo: recipients, at: Date.now(), content: JSON.parse(store.redact(content)) };
  board(p).events.push(event); return event;
}
export function revision(p, store, reason) {
  // Versions and file-operation evidence already have their own durable history.
  const tasks = p.tasks.map(({ history, versions, fileOperations, liveOutput, rawResult, ...task }) => ({ ...task, history: [], versions: [] }));
  const data = JSON.parse(store.redact({ tasks, artifacts: p.artifacts, managedPlanId: p.managedPlanId, decisions: p.decisions }));
  const entry = { id: randomUUID(), at: Date.now(), reason, eventSequence: board(p).events.length, data };
  board(p).revisions.push(entry); return entry;
}
export function taskContext(p, t, employee) {
  const plan = p.approvals.find(a => a.plan?.id === t.planId)?.plan;
  const upstream = p.tasks.filter(x => t.dependencies.includes(x.id)).map(x => {
    const raw = JSON.stringify(x.result ?? x.report);
    return { taskKey: x.key, name: x.name, versionId: x.versionId, result: raw.length <= 8000 ? x.result ?? x.report : { summary: x.result?.summary?.slice(0, 2000), implementation: x.result?.implementation?.slice(0, 2000), artifacts: x.result?.artifacts?.slice(0, 20), evidence: x.result?.evidence?.map(x => x.slice(0, 200)).slice(0, 12), review: x.result?.review, truncated: true, reference: '任务黑板中的完整成果版本；按需读取相关项目文件' } };
  });
  const relevant = items => items.filter(x => x.taskId === t.id || x.taskIds?.includes(t.id) || x.scope === 'project').map(x => ({ text: x.text.slice(0, 4000) })).slice(-8);
  return { approvedScope: plan?.summary ?? p.goal, task: { key: t.key, name: t.name, goal: t.goal, acceptance: t.acceptance, dependencies: t.dependencies }, upstream, decisions: relevant(p.decisions), knowledge: relevant(p.knowledge), experience: relevant(employee.knowledge ?? []), resume: t.resumeContext ?? '' };
}

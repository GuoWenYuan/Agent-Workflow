// Model proposals are data; only the user's approval can activate a plan.
import { parseStructuredObject } from './structured-json.js';
export function parseProposal(text) {
  try { return parseStructuredObject(text); } catch { throw new Error('未返回唯一有效的结构化 JSON 结果，请修正格式；当前结果未生效。'); }
}

export function validatePlan(proposal, members) {
  if (typeof proposal.summary !== 'string' || !proposal.summary.trim() || !Array.isArray(proposal.tasks) || !proposal.tasks.length) throw new Error('计划须包含范围说明和任务');
  const keys = new Set();
  const tasks = proposal.tasks.map(x => {
    const employee = members.find(e => e.id === x.employeeId);
    if (!employee || !['产品经理', '架构师', '执行工程师', 'Reviewer', '交付负责人'].includes(employee.role)) throw new Error('计划只能指派当前群内员工');
    if (proposal.workflowVersion === 2 && employee.role === '产品经理') throw new Error('产品经理只规划任务和记录进度，请将执行任务分配给其他负责人');
    if ((x.role && x.role !== employee.role) || (x.employeeName && x.employeeName !== employee.name)) throw new Error('计划中的员工资料已变化，请重新规划并确认');
    if (typeof x.key !== 'string' || !x.key.trim() || keys.has(x.key)) throw new Error('任务标识缺失或重复');
    keys.add(x.key);
    for (const field of proposal.workflowVersion === 2 ? ['name', 'goal', 'acceptance'] : ['name', 'goal', 'method', 'acceptance']) if (typeof x[field] !== 'string' || !x[field].trim()) throw new Error(proposal.workflowVersion === 2 ? '任务须包含名称、目标、执行人、前置等待和验收标准' : '任务须包含名称、目标、实现方式和验收标准');
    if (proposal.workflowVersion === 2 && x.method) throw new Error('产品经理计划不得指定 method，实现方式由任务执行人决定');
    if (!Array.isArray(x.dependencies) || x.dependencies.some(d => typeof d !== 'string')) throw new Error(`任务「${x.name}」的 dependencies 须为字符串标识数组，无依赖写 []，不能省略、使用 null、字符串或对象`);
    return { key: x.key, name: x.name, goal: x.goal, method: proposal.workflowVersion === 2 ? '' : x.method, workflowVersion: proposal.workflowVersion === 2 ? 2 : 1, acceptance: x.acceptance, employeeId: employee.id, employeeName: employee.name, role: employee.role, dependencies: [...new Set(x.dependencies)] };
  });
  const ancestors = key => {
    const result = new Set(), visiting = new Set();
    const visit = k => {
      if (visiting.has(k)) throw new Error('任务依赖存在循环');
      const task = tasks.find(t => t.key === k); if (!task) throw new Error('任务依赖不存在');
      visiting.add(k);
      for (const dep of task.dependencies) { visit(dep); result.add(dep); }
      visiting.delete(k);
    };
    visit(key); return result;
  };
  for (const t of tasks) ancestors(t.key);
  const implementations = tasks.filter(t => t.role === '执行工程师'), reviews = tasks.filter(t => t.role === 'Reviewer'), deliveries = tasks.filter(t => t.role === '交付负责人');
  if (!implementations.length || !reviews.length || !deliveries.length) throw new Error('执行计划须包含实现、独立 Review 和交付任务');
  for (const t of implementations) if (!reviews.some(r => r.employeeId !== t.employeeId && ancestors(r.key).has(t.key))) throw new Error('每项实现须有依赖该成果的独立 Review');
  for (const r of reviews) if (implementations.some(t => !ancestors(r.key).has(t.key))) throw new Error('独立 Review 须等待本计划全部实现完成，以核查同一成果版本');
  for (const r of reviews) if (!deliveries.some(d => ancestors(d.key).has(r.key))) throw new Error('交付须依赖独立 Review');
  return tasks;
}

export function isPlanConfirmation(text) {
  return /^(?:@\S+\s+)?(?:没问题[，,、\s]*)?(?:确认|批准|同意|可以|好的|好|按方案执行|按计划执行|开始执行|分发任务并开始执行吧|分发任务并开始执行|开始吧)(?:[，,、\s]*(?:按方案执行|按计划执行|开始执行|开始吧))?[。！!\s]*$/.test(text.trim());
}

export function isResumeRequest(text) {
  return /^(?:@\S+\s+)?(?:请\s*)?(?:继续|继续执行|继续当前任务|继续任务|接着执行|接着做|恢复执行|重试|重试当前任务)(?:吧)?[。！!\s]*$/.test(text.trim());
}

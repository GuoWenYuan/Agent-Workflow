// Recover only recorded user approvals that failed before plan activation.
export function recoverStartupApproval(p) {
  if (p.needsReplan || p.managedPlanId || p.tasks.some(t => !t.direct && t.status !== 'cancelled')) return false;
  const candidates = p.approvals.filter(a => a.kind === 'plan' && a.status === 'failed' && a.plan && a.decidedAt && /项目仓库有未提交改动|a branch named .* already exists|Preparing worktree|隔离工作区/.test(a.result ?? '') && p.messages.some(m => m.type === 'user' && m.text.startsWith(a.title + '：批准')));
  const a = candidates.at(-1);
  if (!a || p.approvals.some(other => other.at > a.at && other.kind === 'plan')) return false;
  const oldError = a.result;
  a.status = 'approved'; a.execution = { status: 'failed', error: oldError, at: a.decidedAt, migrated: true };
  a.result = '计划已批准，启动执行失败：' + oldError;
  for (const other of p.approvals) if (other.at > a.at && other.kind === 'start' && ['failed', 'pending', 'deferred', 'approved'].includes(other.status)) { other.status = 'superseded'; other.result = '已恢复原具体计划的用户批准；此空启动审批不再使用。'; }
  p.status = 'blocked';
  return true;
}

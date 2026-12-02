import { readFile, mkdir, realpath } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { runCommand } from './providers.js';

const samePath = async (a, b) => {
  const canonical = async value => { try { return await realpath(value); } catch { return resolve(value); } };
  const [left, right] = await Promise.all([canonical(a), canonical(b)]);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
};
export const git = (cwd, args) => runCommand(process.env.WORKFLOW_GIT || 'git', args, { cwd, timeoutMs: 30000 });
export async function prepareWorkspace(project, dataDir) {
  const source = resolve(project.directory);
  const top = (await git(source, ['rev-parse', '--show-toplevel'])).trim();
  if (!await samePath(top, source)) throw new Error('项目目录必须是 Git 仓库根目录');
  const branch = (await git(source, ['branch', '--show-current'])).trim();
  if (!branch) throw new Error('项目仓库必须位于一个分支上');
  const sourceHead = (await git(source, ['rev-parse', 'HEAD'])).trim();
  const root = join(dataDir, 'workspaces');
  const workspace = project.git?.workspace ?? join(root, project.id);
  const expectedBranch = project.git?.workspaceBranch ?? 'workflow/' + project.id;
  const entries = (await git(source, ['worktree', 'list', '--porcelain', '-z'])).split('\0\0').filter(Boolean).map(record => Object.fromEntries(record.split('\0').filter(Boolean).map(line => { const at = line.indexOf(' '); return at < 0 ? [line, true] : [line.slice(0, at), line.slice(at + 1)]; })));
  let existing;
  for (const entry of entries) if (entry.worktree && await samePath(entry.worktree, workspace)) { existing = entry; break; }
  if (existing) {
    if (existing.prunable || existing.locked || existing.branch !== 'refs/heads/' + expectedBranch) throw new Error('已有工作区状态或分支不匹配，请核查；原文件保留');
    const actualTop = (await git(workspace, ['rev-parse', '--show-toplevel'])).trim();
    const common = (await git(source, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
    const workspaceCommon = (await git(workspace, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
    if (!await samePath(actualTop, workspace) || !await samePath(common, workspaceCommon)) throw new Error('已有工作区不属于当前仓库，请核查');
    if (project.git?.source && !await samePath(project.git.source, source)) throw new Error('工作区绑定的项目目录已变化，请核查');
    if (project.git?.branch && project.git.branch !== branch) throw new Error('目标分支已变化，请核查后重新确认');
    const base = project.git?.base ?? (await git(workspace, ['rev-parse', 'HEAD'])).trim();
    if ((await git(workspace, ['rev-parse', 'HEAD'])).trim() !== base) throw new Error('已有工作区提交已变化，请核查；不会自动重置');
    return { ...project.git, source, workspace, base, branch: project.git?.branch ?? branch, workspaceBranch: expectedBranch, recovered: true, sourceHead, sourceAdvanced: sourceHead !== base };
  }
  if (project.git) throw new Error('已记录的工作区不存在，请核查；不会自动重建或丢弃原成果');
  const status = await git(source, ['status', '--porcelain']);
  if (status.trim()) throw new Error('项目仓库有未提交改动。请先处理，本工作台不会覆盖。');
  if (entries.some(entry => entry.branch === 'refs/heads/' + expectedBranch)) throw new Error('项目分支已绑定其他工作区，请核查实际目录');
  await mkdir(root, { recursive: true });
  // A retained branch without a registered checkout must be checked manually.
  try { await git(source, ['show-ref', '--verify', 'refs/heads/' + expectedBranch]); }
  catch { await git(source, ['worktree', 'add', '-b', expectedBranch, workspace, sourceHead]); return { source, workspace, base: sourceHead, branch, workspaceBranch: expectedBranch }; }
  throw new Error('项目分支仍存在但工作区关联缺失，请核查；不会删除分支或覆盖目录');
}

export async function snapshot(project) {
  const { workspace, base } = project.git;
  const head = (await git(workspace, ['rev-parse', 'HEAD'])).trim();
  if (head !== base) throw new Error('Harness 创建或改变了提交，偏离批准前禁止提交的规则。请先人工核对仓库。');
  // Include tracked changes and hashes of every untracked file, without staging or committing.
  const diff = await git(workspace, ['diff', '--binary', 'HEAD']);
  const names = (await git(workspace, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean).sort();
  const files = [];
  for (const name of names) {
    const data = await readFile(join(workspace, name));
    files.push({ name, bytes: data.length, hash: createHash('sha256').update(data).digest('hex') });
  }
  const status = await git(workspace, ['status', '--short']);
  const changed = (await git(workspace, ['diff', '--name-only', '-z', 'HEAD'])).split('\0').filter(Boolean);
  const sensitivePath = /(^|\/)(\.workflow|secrets|credentials)(\/|$)|(^|\/)\.env($|\.(?!example$))|\.(?:pem|key|p12|pfx)$/i;
  const credential = /\bsk-[A-Za-z0-9_-]{16,}\b|\bgh[pousr]_[A-Za-z0-9]{25,}\b|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/;
  for (const name of [...new Set([...changed, ...names])]) {
    if (sensitivePath.test(name)) throw new Error(`发现敏感文件 ${name}，请移除并加入忽略列表后再准备提交`);
    try {
      const data = await readFile(join(workspace, name));
      if (credential.test(data.toString('utf8'))) throw new Error(`文件 ${name} 包含疑似密钥，提交已阻止（不显示密钥值）`);
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  const hash = createHash('sha256').update(JSON.stringify({ base, diff, files })).digest('hex');
  return { hash, status, diff, files, base };
}

export async function submitApproved(project, approved) {
  const current = await snapshot(project);
  if (current.hash !== approved.hash) throw new Error('成果发生变化，旧审批已失效。请重新 Review 并准备审批。');
  const { source, workspace, base, branch } = project.git;
  if ((await git(source, ['rev-parse', 'HEAD'])).trim() !== base || (await git(source, ['branch', '--show-current'])).trim() !== branch) throw new Error('目标分支已变化，请重新核对和审批');
  if ((await git(source, ['status', '--porcelain'])).trim()) throw new Error('目标仓库有未提交改动，已停止提交');
  if (!current.status.trim()) throw new Error('没有代码改动，不执行空提交');
  await git(workspace, ['add', '--all']);
  await git(workspace, ['-c', 'core.hooksPath=', 'commit', '-m', `feat: ${project.name}`]);
  const commit = (await git(workspace, ['rev-parse', 'HEAD'])).trim();
  // Fast-forward only: source is rechecked by Git, no automatic conflict resolution.
  await git(source, ['-c', 'core.hooksPath=', 'merge', '--ff-only', commit]);
  return { commit, target: branch, action: '本地 Git commit + fast-forward 集成（未推送、未部署）' };
}

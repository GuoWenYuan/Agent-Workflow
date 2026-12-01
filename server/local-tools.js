import { lstat, realpath, readFile, writeFile, mkdir, readdir, unlink } from 'node:fs/promises';
import { resolve, relative, join, dirname, isAbsolute } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { bashDefinition, executeBash } from './bash-tool.js';

const hash = text => createHash('sha256').update(text).digest('hex');
const protectedPath = /(^|[\\/])(\.git|\.workflow|secrets|credentials|\.aws|\.ssh)([\\/]|$)|(^|[\\/])\.env($|\.(?!example$))|(?:\.local\.(?:json|ya?ml)|\.(?:pem|key|p12|pfx))$/i;
const credential = /\bsk-[A-Za-z0-9_-]{12,}\b|\bgh[pousr]_[A-Za-z0-9]{25,}\b|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/;
const schema = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const string = { type: 'string' };
export const localToolDefinitions = [
  { name: 'read', description: 'Read a UTF-8 file. Optional offset is a 1-based line (default 1), optional limit is at most 1000 lines (default 200).', parameters: { ...schema({ path: string, offset: { type: 'integer' }, limit: { type: 'integer' } }), required: ['path'] } },
  bashDefinition,
  { name: 'list', description: 'List one directory. Paths are relative to the working directory.', parameters: schema({ path: string }) },
  { name: 'write', description: 'Create or overwrite a UTF-8 file. Read existing files first. Parent directories are created.', parameters: schema({ path: string, content: string }) },
  { name: 'edit', description: 'Replace one exact unique text block in a UTF-8 file. Read the file first.', parameters: schema({ path: string, oldText: string, newText: string }) }
];

export async function createLocalTools({ cwd, writable = false, commands = false, backupDir, changes = [], shellRuns = [], secrets = [], signal, onProgress, onChange = async () => {} }) {
  const root = await realpath(resolve(cwd));
  const check = () => signal?.throwIfAborted();
  const safeContent = text => {
    if (credential.test(text) || secrets.filter(Boolean).some(key => text.includes(key))) throw new Error('文件包含疑似凭据，工具拒绝读取或写入（不显示内容）');
    if (Buffer.byteLength(text) > 1_000_000 || text.includes('\0')) throw new Error('仅支持不超过 1 MB 的 UTF-8 文本文件');
    return text;
  };
  async function pathFor(input) {
    check();
    if (typeof input !== 'string' || !input || input.includes(':') && !isAbsolute(input)) throw new Error('无效文件路径');
    const path = resolve(root, input), rel = relative(root, path);
    if (rel === '..' || rel.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) || isAbsolute(rel)) throw new Error('路径超出本次项目工作目录');
    if (protectedPath.test(rel)) throw new Error('禁止访问凭据、运行数据或 Git 内部文件');
    let cursor = root;
    for (const part of rel.split(/[\\/]/).filter(Boolean)) {
      cursor = join(cursor, part);
      try { const info = await lstat(cursor); if (info.isSymbolicLink() || info.isFile() && info.nlink > 1) throw new Error('禁止通过链接访问文件'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    check(); return path;
  }
  async function contents(path) {
    try { const info = await lstat(path); if (!info.isFile() || info.size > 1_000_000) throw new Error('仅支持不超过 1 MB 的文本文件'); return safeContent(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(path))); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  async function mutate(path, before, after) {
    safeContent(after); check();
    if (!backupDir) throw new Error('缺少变更备份目录');
    await mkdir(backupDir, { recursive: true });
    const change = changes.find(c => c.path === relative(root, path));
    const entry = change ?? { path: relative(root, path), beforeHash: before === null ? null : hash(before), backup: before === null ? null : randomUUID() + '.txt' };
    if (!change && entry.backup) await writeFile(join(backupDir, entry.backup), before, { mode: 0o600 });
    // Persist the planned hash before the write so an interruption remains recoverable.
    entry.afterHash = hash(after); if (!change) changes.push(entry); await onChange();
    check(); await pathFor(path);
    if (await contents(path) !== before) throw new Error('文件已被其他操作修改，请重新读取后再编辑');
    await mkdir(dirname(path), { recursive: true }); check(); await writeFile(path, after, 'utf8');
    return `已写入 ${entry.path}（${Buffer.byteLength(after)} 字节）；撤销记录已保存。`;
  }
  return {
    definitions: localToolDefinitions.filter(t => t.name === 'bash' ? commands : writable || ['read', 'list'].includes(t.name)),
    async execute(name, args) {
      if (!this.definitions.some(t => t.name === name)) throw new Error('本次任务没有该工具权限');
      if (name === 'bash') {
        let entry;
        try {
          const result = await executeBash(args, { cwd: root, signal, secrets, onProgress, onStart: async run => { entry = { ...run, at: Date.now(), status: 'running' }; shellRuns.push(entry); await onChange(); } });
          entry.result = JSON.parse(result); entry.status = entry.result.exit_code === 0 ? 'succeeded' : 'failed'; return result;
        } catch (error) { if (entry) { entry.status = signal?.aborted ? 'cancelled' : 'failed'; entry.error = error.message; } throw error; }
        finally { if (entry) { entry.finishedAt = Date.now(); await onChange(); } }
      }
      const path = await pathFor(args.path);
      if (name === 'list') return (await readdir(path, { withFileTypes: true })).filter(e => !protectedPath.test(relative(root, join(path, e.name)))).slice(0, 1000).map(e => e.name + (e.isDirectory() ? '/' : '')).join('\n');
      const before = await contents(path); check();
      if (name === 'read') {
        if (before === null) throw new Error('文件不存在');
        const offset = args.offset ?? 1, limit = args.limit ?? 200;
        if (!Number.isInteger(offset) || offset < 1 || !Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('读取行范围无效');
        const lines = before.split('\n');
        return lines.slice(offset - 1, offset - 1 + limit).map((line, i) => `${offset + i}: ${line}`).join('\n').slice(0, 60000) + `\n[共 ${lines.length} 行]`;
      }
      if (name === 'write') { if (typeof args.content !== 'string') throw new Error('content 必须为文本'); return mutate(path, before, args.content); }
      if (before === null || typeof args.oldText !== 'string' || !args.oldText || typeof args.newText !== 'string') throw new Error('edit 需要已有文件和非空 oldText');
      if (!before.includes(args.oldText) || before.indexOf(args.oldText) !== before.lastIndexOf(args.oldText)) throw new Error('oldText 必须精确且唯一匹配；请重新读取文件');
      return mutate(path, before, before.replace(args.oldText, () => args.newText));
    },
    async undo() {
      // Validate every file before touching any, preserving subsequent user edits.
      const entries = [];
      for (const change of changes) {
        const path = await pathFor(change.path), current = await contents(path);
        const currentHash = current === null ? null : hash(current);
        if (currentHash === change.beforeHash) continue;
        if (currentHash !== change.afterHash) throw new Error(`文件 ${change.path} 已有后续修改，撤销已停止，请先核对差异`);
        const before = change.backup ? await contents(join(backupDir, change.backup)) : null;
        if ((before === null ? null : hash(before)) !== change.beforeHash) throw new Error('撤销备份不完整');
        entries.push({ path, current, before });
      }
      for (const entry of entries) {
        await pathFor(entry.path); check();
        if (await contents(entry.path) !== entry.current) throw new Error('撤销期间文件已变化，请核对后重试');
        if (entry.before === null) await unlink(entry.path); else await writeFile(entry.path, entry.before, 'utf8');
      }
      return entries.length;
    }
  };
}

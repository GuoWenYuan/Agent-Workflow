import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const bashDefinition = {
  name: 'bash',
  description: 'Execute a real Bash command in the task working directory. Use for tests, builds and local inspection. Returns combined stdout/stderr, exit_code, duration and truncation. timeout is seconds, default 120, maximum 3600. Runs with local OS permissions, not a filesystem sandbox. Never read credentials, erase user data or Git history, commit, integrate, push or deploy. Shell changes are not automatically reversible; use write/edit for file changes.',
  parameters: { type: 'object', properties: { command: { type: 'string' }, timeout: { type: 'number', minimum: 0, maximum: 3600 } }, required: ['command'], additionalProperties: false }
};

export async function findBash() {
  if (process.env.WORKFLOW_BASH) { await access(process.env.WORKFLOW_BASH); return process.env.WORKFLOW_BASH; }
  if (process.platform !== 'win32') return '/bin/bash';
  const candidates = [join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe'), join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'bin', 'bash.exe')];
  for (const part of (process.env.PATH || '').split(';')) {
    candidates.push(join(part, 'bash.exe'));
    if (/[/\\]cmd$/i.test(part)) candidates.push(join(dirname(part), 'bin', 'bash.exe'));
  }
  // Avoid System32/bash.exe: that is a WSL launcher with different filesystem semantics.
  for (const candidate of candidates) {
    if (/[/\\]System32[/\\]/i.test(candidate)) continue;
    try {
      // Git's bin/bash.exe launcher can exit before usr/bin/bash.exe, losing
      // the root PID needed by taskkill /T while descendants hold our pipes.
      const direct = /[/\\]bin[/\\]bash\.exe$/i.test(candidate) ? join(dirname(dirname(candidate)), 'usr', 'bin', 'bash.exe') : candidate;
      try { await access(direct); return direct; } catch {}
      await access(candidate); return candidate;
    } catch {}
  }
  throw new Error('未找到 Bash。请安装 Git for Windows，或用 WORKFLOW_BASH 指定 bash.exe 的完整路径；不会自动安装。');
}

function shellEnvironment(bash) {
  const env = {};
  // Do not forward provider keys or the server's runtime configuration to tools.
  const allowed = /^(PATH|PATHEXT|SystemRoot|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|ProgramFiles|ProgramFiles\(x86\)|LANG|LC_ALL|NUMBER_OF_PROCESSORS)$/i;
  for (const [name, value] of Object.entries(process.env)) if (allowed.test(name)) env[name] = value;
  if (process.platform === 'win32') {
    const pathKey = Object.keys(env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH';
    env[pathKey] = `${dirname(bash)};${join(dirname(dirname(dirname(bash))), 'mingw64', 'bin')};${env[pathKey] ?? ''}`;
  }
  return { ...env, BASH_ENV: '', ENV: '', GIT_TERMINAL_PROMPT: '0', CI: '1', NO_COLOR: '1' };
}

export function redactShellText(text, secrets = []) {
  for (const key of secrets.filter(Boolean).sort((a, b) => b.length - a.length)) text = text.split(key).join('[密钥已隐藏]');
  return text.replace(/\bsk-[A-Za-z0-9_-]{12,}\b|\bgh[pousr]_[A-Za-z0-9]{25,}\b|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g, '[密钥已隐藏]');
}

export async function executeBash({ command, timeout = 120 }, { cwd, signal, secrets = [], onProgress = () => {}, onStart = async () => {} }) {
  signal?.throwIfAborted();
  if (typeof command !== 'string' || !command.trim() || command.length > 32000 || command.includes('\0')) throw new Error('Bash command 必须为非空文本，最长 32000 字符');
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 3600) throw new Error('命令超时必须为大于 0、不超过 3600 的秒数');
  if (redactShellText(command, secrets) !== command) throw new Error('命令包含疑似凭据，执行已拒绝（不显示内容）');
  // Defense in depth only: arbitrary programs can bypass textual checks. This is not an OS sandbox.
  if (/\bgit\b[^\n;&|]*\b(commit|merge|push|reset|clean|rebase|checkout|switch|restore|update-ref|cherry-pick|revert)\b/i.test(command) || /\brm\b[^\n;&|]*\s-[\w-]*r[\w-]*f|\brm\b[^\n;&|]*\s-[\w-]*f[\w-]*r|\bRemove-Item\b|\brmdir\s+\/s\b/i.test(command)) throw new Error('本次命令涉及提交、集成、Git 历史或递归删除，请通过明确的项目操作处理');
  const bash = await findBash();
  await onStart({ shell: bash, command, timeout }); signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    // Keep Bash alive for background jobs so termination still has a live
    // process-tree root. Preserve the command's exit status after waiting.
    const script = `trap 'workflow_exit_status=$?; trap - EXIT; wait; exit "$workflow_exit_status"' EXIT\n${command}`;
    const child = spawn(bash, ['--noprofile', '--norc', '-c', script], { cwd, env: shellEnvironment(bash), shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', bytes = 0, truncated = false, reason = '', settled = false, killing, stopTimer;
    const outDecoder = new TextDecoder(), errDecoder = new TextDecoder();
    const stop = why => {
      if (reason || settled) return; reason = why;
      onProgress(`\nBash：${why}，正在停止进程\n`);
      if (child.pid && process.platform === 'win32') {
        killing = new Promise(r => {
          const killer = spawn(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          killer.once('error', () => { child.kill(); r(); }); killer.once('close', r);
        });
      } else if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
      // A broken termination command or inherited pipe must not hold a task
      // forever. This reports failure, not successful descendant termination.
      stopTimer = setTimeout(() => {
        child.stdout.destroy(); child.stderr.destroy();
        finish(null, child.exitCode, child.signalCode).catch(reject);
      }, 2000);
    };
    const timer = setTimeout(() => stop('命令执行超时'), Math.ceil(timeout * 1000));
    const abort = () => stop('命令已停止'); signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort();
    const capture = (chunk, decoder) => {
      bytes += chunk.length; output += decoder.decode(chunk, { stream: true });
      if (Buffer.byteLength(output) > 100000) { output = output.slice(-50000); truncated = true; }
      // Report observable output without exposing a secret split across stream chunks.
      onProgress(`\nBash 已接收输出（累计 ${bytes} 字节）\n`);
      if (bytes > 2_000_000) stop('命令输出超过 2 MB，已停止');
    };
    child.stdout.on('data', chunk => capture(chunk, outDecoder)); child.stderr.on('data', chunk => capture(chunk, errDecoder));
    const finish = async (error, code, stopSignal) => {
      if (settled) return; settled = true; clearTimeout(timer); clearTimeout(stopTimer); signal?.removeEventListener('abort', abort);
      if (killing) await Promise.race([killing, new Promise(r => { const timer = setTimeout(r, 1000); timer.unref(); })]);
      output += outDecoder.decode() + errDecoder.decode();
      const redacted = redactShellText(output, secrets), lines = redacted.split('\n');
      const safeOutput = lines.slice(-2000).join('\n');
      const result = { output: safeOutput.slice(-50000), exit_code: code, signal: stopSignal ?? null, wall_time_seconds: (Date.now() - startedAt) / 1000, truncated: truncated || lines.length > 2000 || safeOutput.length > 50000, output_bytes: bytes };
      onProgress(`\nBash 退出码：${code ?? '未正常退出'}${reason ? '；' + reason : ''}\n${result.output}\n`);
      if (error) return reject(new Error('无法启动 Bash 进程，请检查本地环境'));
      if (reason) return reject(new Error(`${reason}\n${JSON.stringify(result)}`));
      resolve(JSON.stringify(result));
    };
    child.once('error', error => { finish(error).catch(reject); }); child.once('close', (code, stopSignal) => { finish(null, code, stopSignal).catch(reject); });
  });
}

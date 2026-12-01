import { spawn } from 'node:child_process';

export function runCommand(command, args, { cwd, signal, onProgress = () => {}, timeoutMs = 3600000, stdin = '', maxOutput = 2_000_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], signal });
    let output = '', errors = '', settled = false, overflow = false;
    const timer = setTimeout(() => child.kill(), timeoutMs);
    const finish = (err, result) => { if (settled) return; settled = true; clearTimeout(timer); err ? reject(err) : resolve(result); };
    const capture = (chunk, error) => {
      const text = chunk.toString();
      if (output.length + errors.length + text.length > maxOutput) { overflow = true; child.kill(); return; }
      if (error) errors += text; else output += text;
      onProgress(text);
    };
    child.stdout.on('data', c => capture(c, false)); child.stderr.on('data', c => capture(c, true));
    child.on('error', e => finish(e));
    child.on('close', (code, stopSignal) => finish(overflow ? new Error('输出超出限制，已停止。') : code === 0 ? null : new Error(`命令退出 ${code ?? stopSignal}：${errors.slice(-2000)}`), output));
    child.stdin.on('error', () => {}); child.stdin.end(stdin);
  });
}

export async function callProvider(connection, key, prompt, options = {}) {
  if (connection.type === 'demo') {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, options.demoDelay ?? 350);
      options.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('执行已暂停')); }, { once: true });
    });
    return '[本地演示] 已按任务说明整理方向与成果。本次仅演示协作与审批流程，没有调用 AI，也没有修改项目代码。';
  }
  if (connection.type === 'api') {
    const signal = AbortSignal.any([options.signal ?? new AbortController().signal, AbortSignal.timeout(options.timeoutMs ?? 120000)]);
    const response = await fetch(connection.baseUrl.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST', signal, redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({ model: connection.model, messages: [{ role: 'system', content: '你是项目中的 AI 员工。按指令交付可核实结果，说明实现方式、依据与局限。没有实际执行工具时不得声称已运行测试或修改代码。' }, { role: 'user', content: prompt }] })
    });
    if (!response.ok) throw new Error(`API 返回 HTTP ${response.status}。请检查地址、模型、额度与认证。`);
    const raw = await response.text();
    if (raw.length > 2_000_000) throw new Error('API 响应过大');
    const result = JSON.parse(raw);
    if (typeof result.choices?.[0]?.message?.content !== 'string') throw new Error('服务未返回兼容的文本结果');
    options.onUsage?.(result.usage); return result.choices[0].message.content;
  }
  if (connection.type === 'harness') {
    const replace = value => value.replaceAll('{prompt}', prompt).replaceAll('{cwd}', options.cwd ?? '');
    return runCommand(connection.command, connection.args.map(replace), { ...options, stdin: connection.promptViaStdin ? prompt : '' });
  }
  throw new Error('未知接入类型');
}

export function validateConnection(input) {
  const c = { name: String(input.name ?? '').trim(), type: input.type };
  if (!c.name || c.name.length > 100) throw new Error('请输入有效的接入名称');
  if (!['api', 'harness'].includes(c.type)) throw new Error('请选择 API 或 Harness');
  if (c.type === 'api') {
    const url = new URL(String(input.baseUrl));
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('服务地址必须是无认证参数的 HTTP(S) 地址');
    if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('远程 API 必须使用 HTTPS，避免泄露密钥');
    c.baseUrl = url.toString().replace(/\/$/, ''); c.model = String(input.model ?? '').trim();
    if (!c.model) throw new Error('请输入模型名称');
    c.capabilities = ['文本生成'];
  } else {
    c.command = String(input.command ?? '').trim();
    c.args = Array.isArray(input.args) ? input.args : JSON.parse(input.args || '[]');
    if (!c.command || !Array.isArray(c.args) || c.args.some(a => typeof a !== 'string') || c.args.length > 100) throw new Error('请配置可执行文件与字符串参数数组');
    if (/\.(bat|cmd)$/i.test(c.command)) throw new Error('请选择可执行文件，或用 node.exe 配合 CLI 的 JavaScript 入口；不自动启用 shell');
    c.promptViaStdin = Boolean(input.promptViaStdin); c.capabilities = ['命令执行（本机权限）', '输出采集'];
  }
  return c;
}

import { spawn } from 'node:child_process';
import { isIP } from 'node:net';
import { runApiTools } from './api-tools.js';

export const apiPresets = [
  { id: 'custom', name: '自定义 / 中转服务', protocol: 'openai', baseUrl: '', model: '' },
  { id: 'openai', name: 'OpenAI', protocol: 'openai', baseUrl: 'https://api.openai.com/v1', model: '' },
  { id: 'responses', name: 'OpenAI Responses', protocol: 'responses', baseUrl: 'https://api.openai.com/v1', model: '' },
  { id: 'anthropic', name: 'Anthropic / Claude', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: '' },
  { id: 'gemini', name: 'Google Gemini', protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: '' },
  { id: 'deepseek', name: 'DeepSeek', protocol: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { id: 'kimi', name: 'Kimi / Moonshot', protocol: 'openai', baseUrl: 'https://api.moonshot.cn/v1', model: 'kimi-k2.5' },
  { id: 'openrouter', name: 'OpenRouter', protocol: 'openai', baseUrl: 'https://openrouter.ai/api/v1', model: '' },
  { id: 'ollama', name: 'Ollama（本机）', protocol: 'openai', baseUrl: 'http://localhost:11434/v1', model: '' }
];

const systemPrompt = '你是项目中的 AI 员工。按指令交付可核实结果，说明实现方式、依据与局限。没有实际执行工具时不得声称已运行测试或修改代码。';
function headers(connection, key) {
  const protocol = connection.protocol ?? 'openai';
  return { 'Content-Type': 'application/json', ...(protocol === 'anthropic' ? { 'anthropic-version': '2023-06-01', ...(key ? { 'x-api-key': key } : {}) } : protocol === 'gemini' ? (key ? { 'x-goog-api-key': key } : {}) : (key ? { Authorization: `Bearer ${key}` } : {})) };
}
function endpoint(connection, suffix) { return connection.baseUrl.replace(/\/$/, '') + suffix; }
function responseText(protocol, result) {
  if (protocol === 'anthropic') return result.content?.filter(c => c.type === 'text').map(c => c.text).join('');
  if (protocol === 'gemini') return result.candidates?.[0]?.content?.parts?.map(p => p.text ?? '').join('');
  if (protocol === 'responses') return result.output?.flatMap(o => o.content ?? []).filter(c => c.type === 'output_text').map(c => c.text).join('') ?? result.output_text;
  return result.choices?.[0]?.message?.content;
}
async function readResult(response, protocol, options) {
  if (!(response.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const raw = await response.text();
    if (raw.length > 2_000_000) throw new Error('API 响应过大');
    const result = JSON.parse(raw), text = responseText(protocol, result);
    options.onUsage?.(result.usage ?? result.usageMetadata);
    if (typeof text !== 'string' || !text) throw new Error('服务未返回兼容的文本结果');
    options.onProgress?.(text); return text;
  }
  let buffer = '', output = '', size = 0, done = false;
  const decoder = new TextDecoder();
  const event = frame => {
    const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (!data) return;
    if (data === '[DONE]') { done = true; return; }
    const value = JSON.parse(data);
    if (value.error || value.type === 'error' || value.type === 'response.failed') throw new Error('API 流式响应失败');
    let text = '';
    if (protocol === 'anthropic') text = value.type === 'content_block_delta' ? value.delta?.text ?? '' : value.type === 'content_block_start' ? value.content_block?.text ?? '' : '';
    else if (protocol === 'gemini') text = responseText(protocol, value) ?? '';
    else if (protocol === 'responses') text = value.type === 'response.output_text.delta' ? value.delta ?? '' : '';
    else text = value.choices?.[0]?.delta?.content ?? '';
    if (text) { output += text; options.onProgress?.(text); }
    if (value.usage || value.usageMetadata || value.response?.usage || value.message?.usage) options.onUsage?.(value.usage ?? value.usageMetadata ?? value.response?.usage ?? value.message.usage);
    if (['message_stop', 'response.completed'].includes(value.type) || value.candidates?.[0]?.finishReason || value.choices?.[0]?.finish_reason) done = true;
  };
  for await (const chunk of response.body) {
    size += chunk.length; if (size > 2_000_000) throw new Error('API 响应过大');
    buffer += decoder.decode(chunk, { stream: true }).replace(/\r/g, '');
    let end; while ((end = buffer.indexOf('\n\n')) >= 0) { event(buffer.slice(0, end)); buffer = buffer.slice(end + 2); }
  }
  buffer += decoder.decode(); if (buffer.trim()) event(buffer);
  if (!done || !output) throw new Error('API 输出中断或未返回文本，请核查后重试');
  return output;
}

export async function listModels(connection, key, options = {}) {
  const c = validateConnection({ ...connection, model: connection.model || 'model-list' });
  if (c.type !== 'api') throw new Error('只有 API 接入可获取模型列表');
  const response = await fetch(endpoint(c, '/models'), { headers: headers(c, key), redirect: 'error', signal: AbortSignal.timeout(options.timeoutMs ?? 15000) });
  if (!response.ok) throw new Error(`模型列表返回 HTTP ${response.status}；可手动填写模型 ID。`);
  const raw = await response.text(); if (raw.length > 2_000_000) throw new Error('模型列表过大');
  const result = JSON.parse(raw);
  const models = (result.data ?? result.models ?? []).map(m => ({ id: String(m.id ?? m.name ?? '').replace(/^models\//, ''), name: String(m.displayName ?? m.id ?? m.name ?? '') })).filter(m => m.id);
  return [...new Map(models.map(m => [m.id, m])).values()].slice(0, 1000);
}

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
    child.on('error', e => { if (e.name !== 'AbortError') finish(e); });
    child.on('close', (code, stopSignal) => finish(signal?.aborted ? new Error('执行已停止') : overflow ? new Error('输出超出限制，已停止。') : code === 0 ? null : new Error(`命令退出 ${code ?? stopSignal}：${errors.slice(-2000)}`), output));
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
    if (options.tools && !options.payload) return runApiTools(connection, prompt, options, (payload, suffix) => options.request ? options.request(payload, suffix) : callProvider(connection, key, prompt, { ...options, tools: undefined, payload, suffix }));
    const signal = AbortSignal.any([options.signal ?? new AbortController().signal, AbortSignal.timeout(options.timeoutMs ?? 120000)]);
    const protocol = connection.protocol ?? 'openai', stream = connection.stream !== false;
    let suffix = '/chat/completions', payload = { model: connection.model, messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: prompt }], stream };
    if (protocol === 'openai' && stream) payload.stream_options = { include_usage: true };
    if (protocol === 'anthropic') { suffix = '/messages'; payload = { model: connection.model, max_tokens: connection.maxTokens ?? 4096, system: systemPrompt, messages: [{ role: 'user', content: prompt }], stream }; }
    if (protocol === 'responses') { suffix = '/responses'; payload = { model: connection.model, instructions: systemPrompt, input: prompt, stream }; }
    if (protocol === 'gemini') { suffix = `/models/${encodeURIComponent(connection.model)}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`; payload = { systemInstruction: { parts: [{ text: systemPrompt }] }, contents: [{ role: 'user', parts: [{ text: prompt }] }] }; }
    if (options.payload) { payload = options.payload; suffix = options.suffix; }
    const response = await fetch(endpoint(connection, suffix), { method: 'POST', signal, redirect: 'error', headers: headers(connection, key), body: JSON.stringify(payload) });
    if (!response.ok) throw new Error(`API 返回 HTTP ${response.status}。请检查地址、模型、额度与认证。`);
    if (options.payload) {
      const raw = await response.text(); if (raw.length > 2_000_000) throw new Error('API 响应过大');
      const result = JSON.parse(raw); if (result.error) throw new Error('API 工具响应失败');
      options.onUsage?.(result.usage ?? result.usageMetadata); return result;
    }
    return readResult(response, protocol, options);
  }
  if (connection.type === 'harness') {
    const replace = value => value.replaceAll('{prompt}', prompt).replaceAll('{cwd}', options.cwd ?? '');
    return runCommand(connection.command, connection.args.map(replace), { ...options, stdin: connection.promptViaStdin ? prompt : '' });
  }
  throw new Error('未知接入类型');
}

function allowsHttp(hostname) {
  if (['localhost', '127.0.0.1', '[::1]'].includes(hostname)) return true;
  if (isIP(hostname) !== 4) return false;
  const [first, second] = hostname.split('.').map(Number);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}

export function validateConnection(input) {
  const c = { name: String(input.name ?? '').trim(), type: input.type };
  if (!c.name || c.name.length > 100) throw new Error('请输入有效的接入名称');
  if (!['api', 'harness'].includes(c.type)) throw new Error('请选择 API 或 Harness');
  if (c.type === 'api') {
    const url = new URL(String(input.baseUrl));
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('服务地址必须是无认证参数的 HTTP(S) 地址');
    if (url.protocol !== 'https:' && !allowsHttp(url.hostname)) throw new Error('公网 API 必须使用 HTTPS；HTTP 仅支持本机或内网 IPv4 地址（10.*、172.16–31.*、192.168.*）');
    c.baseUrl = url.toString().replace(/\/$/, ''); c.model = String(input.model ?? '').trim();
    c.protocol = input.protocol ?? 'openai';
    if (!['openai', 'responses', 'anthropic', 'gemini'].includes(c.protocol)) throw new Error('不支持的 API 协议');
    c.preset = apiPresets.some(p => p.id === input.preset) ? input.preset : 'custom';
    c.stream = input.stream !== false; c.maxTokens = Number(input.maxTokens ?? 4096);
    if (!Number.isInteger(c.maxTokens) || c.maxTokens < 1 || c.maxTokens > 200000) throw new Error('最大输出 Token 必须为 1–200000 的整数');
    if (!c.model) throw new Error('请输入模型名称');
    if (/\/(chat\/completions|responses|messages)$/.test(c.baseUrl) || /:(streamGenerateContent|generateContent)$/.test(c.baseUrl)) throw new Error('请填写 API 基础地址，不要包含完整调用接口路径');
    c.capabilities = ['文本生成', '本地读取／目录浏览（工作台工具）', '本地写入／精确编辑（任务授权）', 'Bash 命令／测试（本机权限，任务授权）'];
  } else {
    c.command = String(input.command ?? '').trim();
    c.args = Array.isArray(input.args) ? input.args : JSON.parse(input.args || '[]');
    if (!c.command || !Array.isArray(c.args) || c.args.some(a => typeof a !== 'string') || c.args.length > 100) throw new Error('请配置可执行文件与字符串参数数组');
    if (/\.(bat|cmd)$/i.test(c.command)) throw new Error('请选择可执行文件，或用 node.exe 配合 CLI 的 JavaScript 入口；不自动启用 shell');
    c.promptViaStdin = Boolean(input.promptViaStdin); c.capabilities = ['命令执行（本机权限）', '输出采集'];
  }
  return c;
}

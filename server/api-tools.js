import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { compactToolHistory } from './tool-history.js';

// Canonical history is translated at the protocol boundary, including tool results.
export async function runApiTools(connection, prompt, options, request) {
  const protocol = connection.protocol ?? 'openai';
  let history = [{ role: 'user', text: prompt }], checkpoint = '';
  const observations = new Map();
  let unchangedRounds = 0;
  const instruction = `你是 AI 员工。使用本次提供的工具在工作目录 ${options.cwd} 内完成用户任务。先读取再修改，及时说明实现方向。工具输出才是操作证据，不得虚构测试。${options.tools.definitions.some(t => t.name === 'bash') ? 'bash 使用真正的 Bash，可运行测试和本地命令。必须核对 exit_code 和输出，非零退出不能当作成功。命令以本机权限运行，不是目录沙箱；遵守项目范围，不访问凭据、不删除用户数据或改动 Git 历史。使用 write/edit 修改文件以保留撤销记录。Reviewer 只能检查与验证，不修复源码。' : '没有命令权限，不能声称运行测试。'}不得 commit、集成、推送或部署。不得读取或输出凭据。按当前任务约定格式交付，详细证据放入成果文件并返回路径。工具结果没有新变化且相关验证已通过时结束，不重复自检；批量读取相关范围，避免逐行重复探索。`;
  const definitions = options.tools.definitions;
  while (true) {
    const compacted = compactToolHistory(history, checkpoint);
    history = compacted.history; checkpoint = compacted.checkpoint;
    if (compacted.compacted) options.onContextCompacted?.({ retainedEntries: history.length });
    // Preserve call/result pairing and opaque model state, but bound repeated file contents.
    let retained = 0;
    for (let i = history.length - 1; i >= 0; i--) if (history[i].role === 'tool') {
      const h = history[i], available = Math.max(0, Math.min(12000, 48000 - retained));
      if (h.text.length > available) h.text = h.text.slice(0, available) + '\n[工具结果已截断，请用 read 的 offset/limit 读取所需范围；操作记录仍保留在工作台]';
      retained += h.text.length;
    }
    options.signal?.throwIfAborted();
    let payload, suffix = '/chat/completions';
    if (protocol === 'openai') payload = { model: connection.model, stream: true, messages: [{ role: 'system', content: instruction }, ...history.flatMap(h => h.role === 'tool' ? [{ role: 'tool', tool_call_id: h.id, content: h.text }] : h.calls ? [{ role: 'assistant', content: h.text || null, ...(h.reasoning ? { reasoning_content: h.reasoning } : {}), tool_calls: h.calls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } })) }] : [{ role: h.role, content: h.text }])], tools: definitions.map(t => ({ type: 'function', function: t })) };
    else if (protocol === 'responses') {
      suffix = '/responses'; payload = { model: connection.model, stream: true, instructions: instruction, input: history.flatMap(h => h.role === 'tool' ? [{ type: 'function_call_output', call_id: h.id, output: h.text }] : h.calls ? h.output : [{ role: h.role, content: h.text }]), tools: definitions.map(t => ({ type: 'function', ...t })) };
    } else if (protocol === 'anthropic') {
      suffix = '/messages'; const messages = [];
      for (const h of history) {
        const role = h.role === 'tool' ? 'user' : h.role;
        const content = h.role === 'tool' ? [{ type: 'tool_result', tool_use_id: h.id, content: h.text }] : h.content ?? [...(h.text ? [{ type: 'text', text: h.text }] : []), ...(h.calls ?? []).map(c => ({ type: 'tool_use', id: c.id, name: c.name, input: JSON.parse(c.arguments) }))];
        if (messages.at(-1)?.role === role) messages.at(-1).content.push(...content); else messages.push({ role, content });
      }
      payload = { model: connection.model, max_tokens: connection.maxTokens ?? 4096, stream: true, system: instruction, messages, tools: definitions.map(t => ({ name: t.name, description: t.description, input_schema: t.parameters })) };
    } else {
      suffix = `/models/${encodeURIComponent(connection.model)}:streamGenerateContent?alt=sse`;
      const contents = [];
      for (const h of history) {
        const role = h.role === 'assistant' ? 'model' : 'user';
        const parts = h.role === 'tool' ? [{ functionResponse: { id: h.id, name: h.name, response: { result: h.text } } }] : h.parts ?? [...(h.text ? [{ text: h.text }] : []), ...(h.calls ?? []).map(c => ({ functionCall: { id: c.id, name: c.name, args: JSON.parse(c.arguments) } }))];
        if (contents.at(-1)?.role === role) contents.at(-1).parts.push(...parts); else contents.push({ role, parts });
      }
      payload = { systemInstruction: { parts: [{ text: instruction }] }, contents, tools: [{ functionDeclarations: definitions }] };
    }
    if (protocol === 'openai') payload.stream_options = { include_usage: true };
    options.onPhase?.('waiting');
    const result = await request(payload, suffix);
    let text = '', calls = [], parts;
    if (protocol === 'openai') {
      const message = result.choices?.[0]?.message; text = message?.content ?? '';
      calls = (message?.tool_calls ?? []).map(c => ({ id: c.id, name: c.function?.name, arguments: c.function?.arguments }));
      if (['length', 'content_filter'].includes(result.choices?.[0]?.finish_reason)) throw new Error('API 工具响应未完整结束，未执行本轮操作');
    } else if (protocol === 'responses') {
      text = result.output?.flatMap(o => o.content ?? []).filter(c => c.type === 'output_text').map(c => c.text).join('') ?? result.output_text ?? '';
      calls = (result.output ?? []).filter(o => o.type === 'function_call').map(c => ({ id: c.call_id, name: c.name, arguments: c.arguments }));
      if (result.status && result.status !== 'completed') throw new Error('API 工具响应未完整结束');
    } else if (protocol === 'anthropic') {
      text = (result.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('');
      calls = (result.content ?? []).filter(c => c.type === 'tool_use').map(c => ({ id: c.id, name: c.name, arguments: JSON.stringify(c.input) }));
      if (result.stop_reason === 'max_tokens') throw new Error('API 工具响应达到输出上限');
    } else {
      parts = result.candidates?.[0]?.content?.parts; text = (parts ?? []).filter(p => !p.thought).map(p => p.text ?? '').join('');
      calls = (parts ?? []).filter(p => p.functionCall).map(p => ({ id: p.functionCall.id ?? randomUUID(), name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args) }));
      if (result.candidates?.[0]?.finishReason && result.candidates[0].finishReason !== 'STOP') throw new Error('API 工具响应未正常结束');
    }
    if (typeof text !== 'string' || !text && !calls.length) throw new Error('服务未返回兼容的文本或工具结果');
    // Streaming text was already published by the transport. JSON fallback still needs progress.
    if (text && !result.__streamed) options.onProgress?.(text);
    if (!calls.length) return text;
    const ids = new Set();
    for (const call of calls) {
      if (!call.id || ids.has(call.id) || !definitions.some(t => t.name === call.name)) throw new Error('API 返回无效或重复工具调用，未执行本轮操作');
      ids.add(call.id);
      const args = JSON.parse(call.arguments);
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('工具参数必须为对象，未执行本轮操作');
    }
    history.push({ role: 'assistant', text, calls, parts, content: protocol === 'anthropic' ? result.content : undefined, output: result.output, reasoning: result.choices?.[0]?.message?.reasoning_content });
    let newEvidence = false;
    for (const call of calls) {
      options.signal?.throwIfAborted();
      options.onPhase?.('tool', call.name);
      let resultText;
      const key = createHash('sha256').update(call.name + ':' + call.arguments).digest('hex'), previous = observations.get(key);
      if (previous?.repeats >= 4) throw new Error('重复相同工具检查且无新证据，当前成果已保存；请核查后继续');
      if (previous?.repeats >= 3) {
        history.push({ role: 'tool', id: call.id, name: call.name, text: '相同操作已返回相同证据三次，本次未执行。请基于已有结果结束本任务，或说明需核查的不同内容并选择对应工具。' });
        previous.repeats++; continue;
      }
      try {
        const args = JSON.parse(call.arguments);
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('工具参数必须为对象');
        resultText = await options.tools.execute(call.name, args);
      } catch (error) { options.signal?.throwIfAborted(); resultText = `工具失败：${error.message}`; }
      // Exclude changing wall-clock metadata when comparing Bash evidence.
      let evidence = resultText;
      try { const value = JSON.parse(resultText); if (value && typeof value === 'object') { delete value.wall_time_seconds; delete value.duration_ms; delete value.elapsedMs; delete value.durationMs; evidence = JSON.stringify(value); } } catch {}
      evidence = createHash('sha256').update(evidence).digest('hex');
      const repeats = previous?.evidence === evidence ? previous.repeats + 1 : 1;
      if (!previous || previous.evidence !== evidence) newEvidence = true;
      observations.set(key, { evidence, repeats });
      if (observations.size > 256) observations.delete(observations.keys().next().value);
      if (['write', 'edit'].includes(call.name) && !resultText.startsWith('工具失败')) { observations.clear(); newEvidence = true; }
      // Arguments and file contents are not written to progress logs.
      options.onProgress?.(`\n工具 ${call.name}：${resultText.startsWith('工具失败') ? '失败' : '已完成'}\n`);
      history.push({ role: 'tool', id: call.id, name: call.name, text: resultText });
    }
    unchangedRounds = newEvidence ? 0 : unchangedRounds + 1;
    if (unchangedRounds >= 8) throw new Error('连续工具轮次没有新证据，当前成果已保存；请核查后继续');
  }
}

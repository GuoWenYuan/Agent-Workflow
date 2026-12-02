// Assemble complete tool calls before allowing the executor to consume them.
export async function readToolStream(response, protocol, options = {}) {
  const decoder = new TextDecoder();
  let buffer = '', bytes = 0, terminal = false;
  const calls = new Map(), blocks = new Map();
  let text = '', reasoning = '', finish, result = {}, geminiParts = [];
  const progress = value => { if (value) { text += value; options.onProgress?.(value); } };
  const event = frame => {
    const data = frame.split('\n').filter(x => x.startsWith('data:')).map(x => x.slice(5).trimStart()).join('\n');
    if (!data || data === '[DONE]') return;
    const v = JSON.parse(data);
    if (v.error || ['error', 'response.failed', 'response.incomplete'].includes(v.type)) throw new Error('API 工具流返回失败，未执行本轮操作');
    const usage = v.usage ?? v.usageMetadata ?? v.response?.usage ?? v.message?.usage;
    if (usage) options.onUsage?.(usage);
    if (protocol === 'openai') {
      const choice = v.choices?.find(c => (c.index ?? 0) === 0), delta = choice?.delta;
      progress(delta?.content); reasoning += delta?.reasoning_content ?? '';
      for (const c of delta?.tool_calls ?? []) {
        const prior = calls.get(c.index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
        prior.id += c.id ?? ''; prior.function.name += c.function?.name ?? ''; prior.function.arguments += c.function?.arguments ?? '';
        calls.set(c.index, prior);
      }
      if (choice?.finish_reason) { finish = choice.finish_reason; terminal = true; }
    } else if (protocol === 'responses') {
      if (v.type === 'response.output_text.delta') progress(v.delta);
      if (v.type === 'response.completed') { result = v.response; terminal = result?.status === 'completed'; }
    } else if (protocol === 'anthropic') {
      if (v.type === 'message_start') result = { ...v.message, content: [] };
      if (v.type === 'content_block_start') { blocks.set(v.index, { ...v.content_block, json: '' }); if (v.content_block.type === 'text') progress(v.content_block.text); }
      if (v.type === 'content_block_delta') {
        const block = blocks.get(v.index); if (!block) throw new Error('API 工具流顺序无效');
        if (v.delta.type === 'text_delta') { block.text += v.delta.text; progress(v.delta.text); }
        if (v.delta.type === 'input_json_delta') block.json += v.delta.partial_json;
        if (v.delta.type === 'thinking_delta') block.thinking = (block.thinking ?? '') + v.delta.thinking;
        if (v.delta.type === 'signature_delta') block.signature = (block.signature ?? '') + v.delta.signature;
      }
      if (v.type === 'message_delta') result.stop_reason = v.delta?.stop_reason;
      if (v.type === 'message_stop') terminal = true;
    } else {
      const candidate = v.candidates?.[0];
      for (const part of candidate?.content?.parts ?? []) {
        geminiParts.push(part); if (!part.thought) progress(part.text);
      }
      if (candidate?.finishReason) { finish = candidate.finishReason; terminal = true; }
    }
  };
  for await (const chunk of response.body) {
    options.signal?.throwIfAborted(); bytes += chunk.length;
    if (bytes > 2_000_000) throw new Error('API 响应过大');
    buffer += decoder.decode(chunk, { stream: true }).replace(/\r/g, '');
    let end; while ((end = buffer.indexOf('\n\n')) >= 0) { event(buffer.slice(0, end)); buffer = buffer.slice(end + 2); }
  }
  buffer += decoder.decode(); if (buffer.trim()) event(buffer);
  if (!terminal) throw new Error('API 工具流中断，未执行本轮操作；请核查后继续');
  if (protocol === 'openai') return { choices: [{ message: { content: text, reasoning_content: reasoning || undefined, tool_calls: [...calls.entries()].sort((a, b) => a[0] - b[0]).map(x => x[1]) }, finish_reason: finish }] };
  if (protocol === 'responses') return result;
  if (protocol === 'anthropic') {
    result.content = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => { const { json, ...block } = b; if (block.type === 'tool_use' && json) block.input = JSON.parse(json); return block; });
    return result;
  }
  return { candidates: [{ content: { role: 'model', parts: geminiParts }, finishReason: finish }] };
}

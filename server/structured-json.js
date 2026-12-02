// Accept one complete object, including a fenced object with surrounding prose.
// Never choose between multiple candidate objects or repair malformed JSON silently.
export function parseStructuredObject(text) {
  const raw = String(text).trim();
  try { const value = JSON.parse(raw); if (value && typeof value === 'object' && !Array.isArray(value)) return value; } catch {}
  const objects = []; let start = -1, depth = 0, quoted = false, escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (start < 0) { if (c === '{') { start = i; depth = 1; } continue; }
    if (quoted) { if (escaped) escaped = false; else if (c === '\\') escaped = true; else if (c === '"') quoted = false; continue; }
    if (c === '"') quoted = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) { objects.push(raw.slice(start, i + 1)); start = -1; }
  }
  if (start >= 0 || objects.length !== 1) throw new Error('响应须包含唯一完整的 JSON 对象');
  // A top-level array is not a single-object envelope.
  const outer = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  if (outer.startsWith('[')) throw new Error('响应须为 JSON 对象，不能为数组');
  try { return JSON.parse(objects[0]); } catch { throw new Error('JSON 对象格式无效'); }
}

// Usage fields are cumulative response counters, never token estimates.
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
export function normalizeUsage(protocol, raw = {}) {
  let inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens;
  if (protocol === 'anthropic') {
    cacheReadTokens = count(raw.cache_read_input_tokens);
    cacheWriteTokens = count(raw.cache_creation_input_tokens);
    const input = count(raw.input_tokens);
    inputTokens = input === null ? null : input + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
    outputTokens = count(raw.output_tokens);
  } else if (protocol === 'gemini') {
    inputTokens = count(raw.promptTokenCount);
    const output = count(raw.candidatesTokenCount), thoughts = count(raw.thoughtsTokenCount);
    outputTokens = output === null ? null : output + (thoughts ?? 0);
    cacheReadTokens = count(raw.cachedContentTokenCount);
    cacheWriteTokens = null;
    totalTokens = count(raw.totalTokenCount);
  } else {
    inputTokens = count(raw.input_tokens ?? raw.prompt_tokens);
    outputTokens = count(raw.output_tokens ?? raw.completion_tokens);
    cacheReadTokens = count(raw.input_tokens_details?.cached_tokens ?? raw.prompt_tokens_details?.cached_tokens ?? raw.prompt_cache_hit_tokens);
    cacheWriteTokens = count(raw.cache_creation_input_tokens);
    totalTokens = count(raw.total_tokens);
  }
  totalTokens ??= inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null;
  const cacheHitRate = inputTokens > 0 && cacheReadTokens !== null && cacheReadTokens <= inputTokens ? cacheReadTokens / inputTokens : null;
  return { inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens, cacheHitRate };
}

export function summarizeUsage(records) {
  const result = { calls: records.length, succeeded: 0, failed: 0, cancelled: 0, running: 0, reported: 0, durationMs: 0, cacheInputTokens: 0, cacheSamples: 0 };
  for (const field of ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
    const values = records.map(r => r[field]).filter(v => count(v) !== null);
    result[field] = values.length ? values.reduce((a, b) => a + b, 0) : null;
    result[field + 'Samples'] = values.length;
  }
  let cacheReads = 0;
  for (const r of records) {
    if (['succeeded', 'failed', 'cancelled', 'running'].includes(r.status)) result[r.status]++;
    if (r.totalTokens !== null && r.totalTokens !== undefined) result.reported++;
    result.durationMs += r.durationMs ?? 0;
    if (r.inputTokens > 0 && count(r.cacheReadTokens) !== null && r.cacheReadTokens <= r.inputTokens) {
      result.cacheInputTokens += r.inputTokens; cacheReads += r.cacheReadTokens; result.cacheSamples++;
    }
  }
  result.cacheHitRate = result.cacheInputTokens > 0 ? cacheReads / result.cacheInputTokens : null;
  return result;
}

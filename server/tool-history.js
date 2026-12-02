import { createHash } from 'node:crypto';

const digest = value => createHash('sha256').update(value).digest('hex').slice(0, 16);
// Remove whole assistant/tool rounds, preserving protocol pairing and recent opaque state.
export function compactToolHistory(history, checkpoint = '') {
  const root = history[0], groups = [];
  for (const entry of history.slice(1)) {
    if (entry.role === 'assistant') groups.push([entry]);
    else if (groups.length) groups.at(-1).push(entry);
  }
  let size = JSON.stringify(root).length, keep = groups.length;
  for (let i = groups.length - 1; i >= 0; i--) {
    const length = JSON.stringify(groups[i]).length;
    if (groups.length - i > 8 || size + length > 56000) break;
    size += length; keep = i;
  }
  if (keep === 0 || !groups.length) return { history, checkpoint, compacted: false };
  const summaries = groups.slice(0, keep).map(group => {
    const assistant = group[0];
    return {
      text: assistant.text?.slice(0, 600),
      operations: (assistant.calls ?? []).map(call => {
        let args; try { args = JSON.parse(call.arguments); } catch { args = {}; }
        const result = group.find(x => x.role === 'tool' && x.id === call.id)?.text ?? '结果未记录，需核查';
        return { name: call.name, path: args.path, command: args.command?.slice(0, 300), argumentsHash: digest(call.arguments), resultHash: digest(result), result: result.slice(-600) };
      })
    };
  });
  // This is observed evidence, not a model-generated or inferred completion claim.
  checkpoint = (checkpoint + '\n' + JSON.stringify(summaries)).slice(-10000);
  const note = { role: 'user', text: '较早工具轮次已整体压缩；以下为实际调用与结果摘要，未推断任务完成。完整操作记录保留在工作台。结果不足时按需读取文件，勿重复已验证检查。\n' + checkpoint };
  return { history: [root, note, ...groups.slice(keep).flat()], checkpoint, compacted: true };
}

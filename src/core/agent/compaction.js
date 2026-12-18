export const SUMMARIZATION_PROMPT = `You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.

Include:
- Current progress and key decisions made
- Important context, constraints, or user preferences
- What remains to be done (clear next steps)
- Any critical data, examples, or references needed to continue

Reply with plain text only. Tool calls will not run during a checkpoint. Distinguish completed actions from attempts that failed or were skipped.

Be concise, structured, and focused on helping the next LLM seamlessly continue the work.
`;
export const SUMMARY_PREFIX = 'Another language model started to solve this problem and produced a summary of its thinking process. You also have access to the state of the tools that were used by that language model. Use this to build on the work that has already been done and avoid duplicating work. Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:';
export const textOf = (message) => typeof message?.content === 'string' ? message.content : (message?.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n');
export function compactLimit(window, configured) {
  const limit = Number(configured);
  return Math.min(Math.floor(window * 0.9), Number.isSafeInteger(limit) && limit > 0 ? limit : Infinity);
}
export function compactHistory(messages, summary, budget = 20000, assignment) {
  const kept = [];
  const users = messages.filter(m => m.role === 'user' && !textOf(m).startsWith(SUMMARY_PREFIX)).reverse();
  // Reserve at most half for the current assignment when later steering
  // would otherwise evict it. Never reinsert text that was already omitted.
  const index = assignment ? users.findIndex(m => textOf(m) === assignment) : -1;
  const reserve = index > 0 ? Math.min(Math.floor(budget / 2), Math.ceil(Buffer.byteLength(assignment) / 4)) : 0;
  for (const [i, message] of users.entries()) {
    if (budget <= 0) break;
    const space = i < index ? budget - reserve : budget;
    if (space <= 0) continue;
    const text = textOf(message), bytes = Buffer.from(text), tokens = Math.ceil(bytes.length / 4);
    let content = text;
    if (tokens > space) {
      let left = space * 2, right = bytes.length - space * 2;
      while (left > 0 && (bytes[left] & 0xc0) === 0x80) left--;
      while (right < bytes.length && (bytes[right] & 0xc0) === 0x80) right++;
      content = bytes.subarray(0, left).toString() + `…${tokens - space} tokens truncated…` + bytes.subarray(right).toString();
    }
    kept.unshift({ role: 'user', content }); budget -= Math.min(tokens, space);
  }
  return [...kept, { role: 'user', content: `${SUMMARY_PREFIX}\n${summary || '(no summary available)'}` }];
}
export function removeOldest(messages) {
  let index = 1;
  if (messages[0]?.role === 'assistant' || messages[0]?.role === 'toolResult') {
    while (messages[index]?.role === 'toolResult') index++;
  }
  return messages.slice(index);
}

export const requestTokens = ({ usage }) => usage?.totalTokens ||
  ['input', 'output', 'cacheRead', 'cacheWrite'].reduce((n, key) => n + (usage?.[key] ?? 0), 0);

// Reported totals include output but exclude results and steering that followed it.
// This estimate is for scheduling compaction only. Never bill it as provider usage.
export function projectedTokens(messages, input, includePromptOnly = false) {
  let bytes = 0, priorTurn = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === 'assistant') {
      priorTurn = true;
      const tokens = requestTokens(message);
      if (tokens && (!message.provider || message.provider === input.model.provider && message.model === input.model.id)) return tokens + Math.ceil(bytes / 3);
    }
    bytes += 24 + Buffer.byteLength(typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? []));
  }
  if (!priorTurn && !includePromptOnly) {
    // After an interrupted replacement the handoff itself may be the only
    // prior turn. Do not retry an original oversized user prompt.
    if (input.compactionPolicyVersion !== 1 || messages.length < 2 ||
      !messages.some(m => m.role === 'user' && textOf(m).startsWith(SUMMARY_PREFIX))) return 0;
  }
  bytes += Buffer.byteLength(input.systemPrompt ?? '') + Buffer.byteLength(JSON.stringify(input.definitions ?? []));
  return Math.ceil(bytes / 3);
}

export const isOverflow = error => error.name === 'AgentContextWindowExceeded';

function recentTurns(messages) {
  const last = messages.findLastIndex(m => m.role === 'assistant');
  const cut = Math.min(last, Math.floor(messages.length / 2));
  if (cut < 1) return messages;
  const kept = removeOldest(messages.slice(cut - 1));
  const previous = messages.slice(0, cut).findLast(m => m.role === 'user' && textOf(m).startsWith(SUMMARY_PREFIX));
  return previous ? [previous, ...kept] : kept;
}

function clipEvidence(text, budget) {
  const bytes = Buffer.from(text);
  const marker = '\n[Middle omitted for summary. Inspect before relying on missing data.]\n';
  const half = Math.max(0, Math.floor((budget - marker.length) / 2));
  let left = half, right = bytes.length - half;
  while (left && (bytes[left] & 0xc0) === 0x80) left--;
  while (right < bytes.length && (bytes[right] & 0xc0) === 0x80) right++;
  return bytes.toString('utf8', 0, left) + marker + bytes.toString('utf8', right);
}

// Keep the latest batch paired. Share the remaining space among the large results,
// reserving small outputs (e.g. a one-line test failure) at full fidelity.
function summaryContext(messages, input, trim) {
  const context = { systemPrompt: input.systemPrompt, tools: input.definitions,
    messages: [...messages, { role: 'user', content: SUMMARIZATION_PROMPT }] };
  const results = [];
  const skeleton = context.messages.map((m, index) => {
    if (m.role !== 'toolResult') return m;
    const text = textOf(m);
    results.push({ index, text, bytes: Buffer.byteLength(text) });
    return { ...m, content: '' };
  });
  const window = input.model.contextWindow;
  let budget = Math.floor(window * 2.4 / (1 + trim * 0.6)) - Buffer.byteLength(JSON.stringify({ ...context, messages: skeleton }));
  // The next response has never seen the last tool batch. If it fits
  // within half the allowance, keep its middle as well as its ends.
  if (input.compactionPolicyVersion === 1 && results.length) {
    const cut = messages.findLastIndex(m => m.role === 'assistant');
    const start = results.findIndex(r => r.index > cut);
    if (cut >= 0 && start > 0) {
      const latest = results.slice(start).reduce((sum, r) => sum + r.bytes, 0);
      if (latest <= budget / 2 && budget - latest >= start * 96) {
        results.length = start;
        budget -= latest;
      }
    }
  }
  let remaining = results.length;
  for (const { index, text, bytes } of results.sort((a, b) => a.bytes - b.bytes)) {
    const share = Math.max(96, Math.floor(budget / remaining--));
    budget -= Math.min(bytes, share);
    if (bytes > share) context.messages[index] = { ...messages[index], content: clipEvidence(text, share) };
  }
  return context;
}

export async function summarize(history, input, request, turn, canRetryText) {
  const hasCall = response => response.content.some(b => b.type === 'toolCall');
  const finish = response => {
    const summary = textOf(response).trim();
    if (response.stopReason !== 'stop' || hasCall(response) || !summary) return null;
    const assignment = input.compactionPolicyVersion === 1 && input.messages.findLast(m => m.role === 'user' && !textOf(m).startsWith(SUMMARY_PREFIX));
    const budget = Math.min(20000, Math.max(1, Math.floor(input.model.contextWindow * 0.35)));
    return compactHistory(history, summary, budget, assignment ? textOf(assignment) : undefined);
  };
  let messages = history, previousSize = Infinity, overflow;
  for (let trim = 0; ; trim++) {
    const context = summaryContext(messages, input, trim);
    const size = Buffer.byteLength(JSON.stringify(context));
    if (size >= previousSize) throw overflow;
    previousSize = size;
    try {
      const step = 'compact:' + turn + ':' + trim;
      const response = await request(step, context);
      // Reuse the exact tool pairs and clipping that fit, even if an earlier size overflowed.
      const plain = async () => {
        const content = '[Scranton runtime] Summarize progress and outstanding work now. Plain text only, no tools. No requested actions ran during this checkpoint.';
        return finish(await request(step + ':text', { ...context, messages: [...context.messages.slice(0, -1), { role: 'user', content }] }));
      };
      const next = finish(response);
      if (!next && canRetryText && (hasCall(response) || input.compactionPolicyVersion === 1)) {
        canRetryText = false;
        return { messages: await plain() };
      }
      return next ? { messages: next } : { plain };
    } catch (error) {
      if (!isOverflow(error) || trim >= 2) throw error;
      overflow = error;
      messages = recentTurns(messages);
    }
  }
}

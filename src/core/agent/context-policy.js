import { compactLimit, projectedTokens, requestTokens, summarize } from './compaction.js';

const encoded = messages => Buffer.byteLength(JSON.stringify(messages));
const fresh = ({ usage, ...message }) => message;

// Keep the last complete exchange only when it fits with ample headroom.
// The summary already contains the user turns. Move intact steering back
// behind its tool results without duplicating or reordering instructions.
function withLatestResults(history, bare, input, room) {
  const cut = history.findLastIndex(m => m.role === 'assistant');
  if (cut < 1) return;
  const assistant = fresh(history[cut]);
  const calls = assistant.content.filter(block => block.type === 'toolCall');
  if (!calls.length) return;
  const after = history.slice(cut + 1);
  if (!calls.every((call, i) => after[i]?.role === 'toolResult' && after[i].toolCallId === call.id &&
    after[i].toolName === call.name)) return;
  const steering = after.slice(calls.length);
  const position = bare.length - 1 - steering.length;
  if (position < 0 || !steering.every((m, i) => m.role === 'user' && m.content === bare[position + i].content)) return;
  const tail = [assistant, ...after];
  if (encoded(tail) > room * 3) return;
  const head = [...bare.slice(0, position), bare.at(-1)];
  if (encoded(head) >= encoded(history.slice(0, cut))) return;
  const kept = [...head, ...tail];
  if (projectedTokens(kept, input, true) <= room) return kept;
}

// At most one successful summary per turn. A context rejection bypasses
// the growth threshold. If the optional tail did not fit, drop it first.
export function createCompactionPolicy(input, request, replace, warn) {
  const adaptive = input.compactionPolicyVersion === 1;
  const limit = compactLimit(input.model?.contextWindow ?? Infinity, input.compactTokenLimit);
  const growth = Math.max(512, Math.ceil(limit * 0.05));
  let nextAt = limit, optional;
  return function startTurn(turn, history) {
    const pressure = projectedTokens(history, input);
    let attempted = false, retryText, replaced, withoutTail;
    async function reduce(recovery = false, measured = pressure) {
      if (!pressure || (!recovery && measured < nextAt)) return false;
      // The summary already describes the optional exchange. Remove it
      // before paying to summarize fresh results the model has never seen.
      if (optional && !recovery && !attempted) {
        const { bare, length } = optional;
        optional = null;
        const smaller = [...bare, ...history.slice(length).map(fresh)];
        if (history.length > length && projectedTokens(smaller, input, true) < limit) {
          history = replaced = smaller;
          await replace(smaller, 'retire');
          return true;
        }
      }
      if (recovery && withoutTail) {
        replaced = withoutTail;
        optional = withoutTail = null;
        await replace(replaced, 'summary');
        return true;
      }
      if (attempted && !(recovery && retryText)) return false;
      attempted = true;
      // Only a completed but unusable summary qualifies. Never repeat a
      // veto, provider failure or exhausted sequence of overflow trims.
      const fallback = retryText;
      retryText = null;
      let result;
      try {
        result = fallback ? { messages: await fallback() }
          : await summarize(history, input, request, turn, recovery && input.loopPolicyVersion === 1);
      } catch { /* The main request can still fit the original history. */ }
      if (!result?.messages) {
        if (adaptive && !recovery) retryText = result?.plain;
        nextAt = Math.max(limit, (adaptive ? Math.max(pressure, measured) : pressure) + growth);
        await warn('compact:' + turn + (fallback ? ':text' : ''));
        return false;
      }
      const kept = adaptive && !recovery && turn > 0 && withLatestResults(history, result.messages, input, limit - growth);
      optional = kept ? { bare: result.messages, length: kept.length } : null;
      if (kept) withoutTail = result.messages;
      replaced = kept || result.messages;
      await replace(replaced, kept ? 'retain' : 'summary');
      nextAt = limit;
      return true;
    }
    function observe(response) {
      if (!adaptive || !replaced) return;
      // Count only the request that consumed the new summary. Its generated
      // output and subsequent tool results are fresh pressure on the next turn.
      const measured = requestTokens(response) - (response.usage?.output ?? 0);
      const base = measured > 0 ? measured : projectedTokens(replaced, input, true);
      nextAt = Math.max(limit, base + growth);
    }
    function shorter(response) {
      const total = requestTokens(response);
      // A cutoff can exhaust the window even below the input threshold.
      const full = adaptive && total >= input.model.contextWindow * 0.95;
      return reduce(full, total - (response.usage?.output ?? 0));
    }
    return { reduce, observe, shorter };
  };
}

// A history can be incomplete when a workflow is interrupted. Never present silence as success.
export const unknownResult = call => ({
  role: 'toolResult', toolCallId: call.id, toolName: call.name, isError: true,
  content: 'No result was recorded before interruption. The outcome is unknown. Do not automatically repeat this call.',
});

export const skippedResult = (call, reason = 'the batch stopped before this call started') => ({
  role: 'toolResult', toolCallId: call.id, toolName: call.name, isError: true,
  content: 'Not executed: ' + reason + '. Inspect the current state before proceeding.',
});

// Pair only within the original assistant turn. IDs may repeat on later turns. Legacy
// inputs can even contain duplicate IDs within one turn. Consume each receipt at most once.
export function continuableHistory(messages) {
  const history = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === 'toolResult') continue;
    history.push(message);
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    const calls = message.content.filter(block => block.type === 'toolCall');
    if (!calls.length) continue;
    const results = new Map();
    while (messages[i + 1]?.role === 'toolResult') {
      const result = messages[++i];
      const id = result.toolCallId;
      if (!results.has(id)) results.set(id, { entries: [], next: 0 });
      results.get(id).entries.push(result);
    }
    for (const call of calls) {
      const queue = results.get(call.id);
      const result = queue?.entries[queue.next++];
      history.push(result && (!result.toolName || result.toolName === call.name) ? result : unknownResult(call));
    }
  }
  return history;
}

// A cancellation can preempt stream writes. Read the last durable phase only when
// the last assistant response is incomplete. Never synthesize success.
export async function completeTail(messages, turn, readPhase) {
  const end = messages.findLastIndex(m => m.role !== 'toolResult');
  const message = messages[end];
  if (!Number.isSafeInteger(turn) || message?.role !== 'assistant' || !Array.isArray(message.content)) return continuableHistory(messages);
  const calls = message.content.filter(block => block.type === 'toolCall');
  const answered = messages.length - end - 1;
  if (answered >= calls.length) return continuableHistory(messages);
  let state;
  try { state = await readPhase(); } catch { return continuableHistory(messages); }
  const { phase, detail } = state ?? {};
  const index = calls.findIndex((call, n) => detail?.step === `tool:${turn}:${n}` && detail.tool === call.name && detail.callId === call.id);
  if (index < 0 || !['tool_call', 'waiting_approval'].includes(phase)) return continuableHistory(messages);
  // Sequential dispatch checkpoints every result before advancing to the next call.
  // At approval even the current effect cannot have started. Later calls never ran.
  const unstarted = Math.max(answered, index + (phase === 'tool_call' ? 1 : 0));
  return continuableHistory([...messages, ...calls.slice(unstarted).map(call => skippedResult(call))]);
}

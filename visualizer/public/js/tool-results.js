// Contract v1, shared by the recorder's projections and the browser. No DOM or runtime imports.
// The only evidence of a successful tracked tool is its own matching result.
const labels = new Map([
  ['ok', 'Done'], ['failed', 'Failed'], ['denied', 'Denied'], ['invalid', 'Invalid request'],
  ['skipped', 'Not executed'], ['expired', 'Approval expired'], ['timeout', 'Timed out'], ['conflict', 'File changed'], ['unknown', 'Outcome unknown'],
]);

export const UNKNOWN_RESULT = Object.freeze({ outcome: 'unknown' });
export const tracked = call => call?.toolCallId !== undefined;

export function toolRef(e) {
  return tracked(e) ? { toolCallId: e.toolCallId, agent: e.agent, instanceId: e.instanceId, seq: e.seq } : {};
}

export function matchResult(call, event) {
  const r = event?.toolResult;
  if (!r || !tracked(call) || call.result || typeof r.toolCallId !== 'string' || !/^[0-9a-f]{24}$/.test(r.toolCallId)
    || r.toolCallId !== call.toolCallId || call.instanceId !== event.instanceId || call.agent !== event.agent
    || call.tool !== r.tool || !labels.has(r.outcome)) return null;
  return { outcome: r.outcome,
    ...(Number.isSafeInteger(r.durationMs) && r.durationMs >= 0 && { durationMs: r.durationMs }),
    ...(Number.isSafeInteger(r.exitCode) && { exitCode: r.exitCode }),
    ...(Number.isSafeInteger(r.staleAfter) && r.staleAfter > 0 && { staleAfter: r.staleAfter }),
    ...(r.truncated === true && { truncated: true }) };
}

export function resultLabel(result, duration = true) {
  if (!result) return 'Running';
  const timing = result.durationMs >= 1000 ? (result.durationMs / 1000).toFixed(1) + ' s'
    : result.durationMs === 0 ? '<1 ms' : result.durationMs + ' ms';
  const exit = Number.isSafeInteger(result.exitCode) ? 'Exit ' + result.exitCode : '';
  return [exit && ['ok', 'failed'].includes(result.outcome) ? '' : labels.get(result.outcome),
    exit, result.staleAfter ? 'Earlier change failed' : '', result.truncated ? 'Partial output' : '', duration && Number.isSafeInteger(result.durationMs) ? timing : '',
  ].filter(Boolean).join(' · ');
}

export function resultTone(result) {
  if (result.outcome === 'ok' && result.staleAfter) return 'warn';
  return result.outcome === 'ok' ? 'good' : ['failed', 'invalid', 'timeout'].includes(result.outcome) ? 'bad' : 'warn';
}

// A bounded history or single-run archive. Iterate starts in order, pairing only within the same invocation.
// First settlement wins. A missing end is unknown once the lane or the run has stopped.
export function toolHistory(events, ended = false) {
  const calls = new Map(), pending = new Map(), seen = new Set();
  function close(lane) {
    const call = pending.get(lane);
    if (!call) return;
    calls.set(call, UNKNOWN_RESULT);
    pending.delete(lane);
  }
  const closeAll = () => { for (const lane of pending.keys()) close(lane); };
  for (const e of events) {
    const lane = e.instanceId ?? e.agent;
    if (e.type === 'agent_tool') {
      if (tracked(e) && seen.has(e.toolCallId)) continue;
      close(lane);
      calls.set(e, undefined);
      if (tracked(e)) {
        pending.set(lane, e);
        seen.add(e.toolCallId);
      }
    } else if (e.type === 'agent_status' && e.toolResult) {
      const call = pending.get(lane);
      if (!call || call.runId !== e.runId) continue;
      const result = matchResult(call, e);
      if (result) {
        calls.set(call, result);
        pending.delete(lane);
      }
    } else if (e.type === 'agent_finished' || e.type === 'instance_started') close(lane);
    else if (e.type === 'run_finished' || e.type === 'run_started') closeAll();
  }
  if (ended) closeAll();
  return calls;
}

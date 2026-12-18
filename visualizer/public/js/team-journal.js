// Track only the parts of a live Team run used by Chat and Thinking. A tool and its
// outcome occupy one slot so a stream of status or usage updates cannot evict text.
import { teamChatEvent } from './chat-adapter-team.js';
import { matchResult, tracked } from './tool-results.js';

export const CHAT_EVENTS_MAX = 5000;

export function createTeamJournal(cap = CHAT_EVENTS_MAX) {
  const starts = new Map(), pending = new Map();
  let clipped = false, buffer = [], version = 0, cached = null;
  function changed() {
    version++;
    cached = null;
  }
  function reset() {
    clipped = false;
    buffer = [];
    starts.clear();
    pending.clear();
    changed();
  }
  function append(event, before, state) {
    if (before === state) return;
    if (before.runId !== state.runId) reset();
    const lane = event.instanceId ?? event.agent;
    if (event.type === 'agent_status' && event.toolResult) {
      const row = pending.get(lane);
      if (row && matchResult(row.event, event)) {
        row.end = event;
        pending.delete(lane);
        changed();
      }
    } else if (teamChatEvent(event)) {
      const row = { event };
      if (event.type === 'agent_tool') {
        if (tracked(event) && starts.has(event.toolCallId)) return;
        pending.delete(lane);
        if (tracked(event)) {
          pending.set(lane, row);
          starts.set(event.toolCallId, row);
        }
      } else if (event.type === 'agent_finished' || event.type === 'instance_started') pending.delete(lane);
      else if (event.type === 'run_finished') pending.clear();
      buffer.push(row);
      if (buffer.length > cap) {
        clipped = true;
        const [old] = buffer.splice(buffer[0].event.type === 'run_started' ? 1 : 0, 1);
        const actor = old.event.instanceId ?? old.event.agent;
        if (pending.get(actor) === old) pending.delete(actor);
        if (old.event.type === 'agent_tool' && tracked(old.event)) starts.delete(old.event.toolCallId);
      }
      changed();
    } else if (event.instanceId && !Object.hasOwn(before.instances, event.instanceId) && Object.hasOwn(state.instances, event.instanceId)) {
      // A missed instance_started can be recovered from the first status. Refresh the names of earlier messages.
      changed();
    }
  }
  function events() {
    if (!cached) {
      cached = [];
      for (const { event, end } of buffer) {
        cached.push(event);
        if (end) cached.push(end);
      }
    }
    return cached;
  }
  return { append, reset, events, version: () => version, clipped: () => clipped };
}

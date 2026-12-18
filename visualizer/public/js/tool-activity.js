// A run's recent tool requests, including unsuccessful attempts. Legacy journals have no receipts.
import { instanceLabel } from './state.js';
import { resultLabel, resultTone, toolHistory, tracked } from './tool-results.js';
import { cleanLine } from './chat-entries.js';
import { formatWhen } from './format.js';

const problem = result => Boolean(result && resultTone(result) !== 'good');
export const isToolEvent = e => ['agent_tool', 'agent_finished', 'instance_started', 'run_finished'].includes(e.type)
  || (e.type === 'agent_status' && e.toolResult != null);

export function toolActivity(events, state, ended = false) {
  const groups = new Map(), rows = [];
  let issues = 0, pending = 0, partial = 0, legacy = 0;
  for (const [call, result] of toolHistory(events, ended)) {
    const name = call.tool === 'codemode' ? 'Code Mode' : String(call.tool).startsWith('mcp__') ? 'MCP' : cleanLine(call.tool, 80) || 'Unknown tool';
    const group = groups.get(name) ?? { name, count: 0, issues: 0, timed: 0, durationMs: 0 };
    const issue = problem(result);
    if (issue) { issues++; group.issues++; }
    if (!tracked(call)) legacy++;
    else if (!result) pending++;
    if (result?.truncated) partial++;
    if (result?.durationMs != null) {
      group.timed++;
      group.durationMs += result.durationMs;
    }
    group.count++;
    groups.set(name, group);
    const lane = call.instanceId || call.agent;
    const source = instanceLabel(lane, state);
    const label = tracked(call) ? resultLabel(result) : 'Result unavailable';
    const detail = cleanLine(call.targetFile || call.command || call.detail, 240);
    const match = [name, lane, source, detail, label, result?.outcome].join(' ').toLowerCase();
    rows.push({ seq: call.seq, name, lane, source, detail, label, match, issue,
      state: result?.outcome ?? (tracked(call) ? 'running' : 'legacy'), partial: result?.truncated === true,
      when: formatWhen(call.ts), ts: call.ts });
  }
  return { rows: rows.reverse(), groups: [...groups.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    issues, partial, pending, legacy };
}

export function selectCalls(rows, { name, filter, search }) {
  const terms = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter(r => (!name || r.name === name)
    && (filter === 'issues' ? r.issue : filter === 'partial' ? r.partial : true)
    && terms.every(term => r.match.includes(term)));
}

export function createToolActivity() {
  const listeners = new Set();
  let snapshot = { runId: null, clipped: false, ...toolActivity([]) };
  let input;
  return {
    snapshot: () => snapshot,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    set(events, state, { clipped = false, ended = false } = {}) {
      if (events === input && snapshot.runId === state.runId && ended === snapshot.ended && clipped === snapshot.clipped) return;
      input = events;
      snapshot = { runId: state.runId, clipped, ended, ...toolActivity(events, state, ended) };
      for (const fn of listeners) fn();
    },
  };
}

// Event log grid: rows whose detail is cut after two lines (click, Enter or Space to expand), filter buttons,
// auto-scroll that pauses while the user reads back. A store without the DOM; the island (visualizer/src/log/)
// draws the grid and keeps the reader's place.
import { instanceLabel } from './state.js';
import { formatWhen } from './format.js';

export const FOLLOW_SLACK_PX = 24;
export const KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter', ' ']);
// the column of the detail cell, where the stop starts
export const DETAIL = 3;
// what the Type column says; the event's own name stays in the opened row
const TYPE_LABEL = {
  run_started: 'Run started', run_finished: 'Run ended', run_reply: 'Reply', plan_ready: 'Plan', milestone_started: 'Milestone',
  milestone_finished: 'Milestone', milestone_integrated: 'Integrated', cycle_result: 'Cycle', gate_result: 'Gate',
  circuit_breaker: 'Breaker', progress_check: 'Progress', hitl_request: 'Question', hitl_response: 'Answer', instance_started: 'Agent started',
  agent_status: 'Status', agent_tool: 'Tool', agent_finished: 'Turn ended', agent_message: 'Message', hive_write: 'Handoff',
  chat_message: 'Chat', chat_delivery: 'Chat', chat_command_rejected: 'Chat', log: 'Note',
};
export const typeLabel = (type) => TYPE_LABEL[type] ?? String(type ?? '').replace(/_/g, ' ');
// 'ticks': an agent saying it thinks or works, about half of a run's rows; Key events leaves them out
export const rowCategory = (entry) => (entry.type === 'agent_status' && entry.tone === 'muted' ? 'ticks' : entry.category);

// One row as the grid shows it. s: the reducer state, for the names of custom agents.
export function logRow(entry, s) {
  // the column says who in the short form ("Security · m1"); the opened row says it in full, with the id
  const run = entry.source === 'orchestrator';
  const full = run ? 'run' : instanceLabel(entry.source, s);
  const type = typeLabel(entry.type);
  const when = formatWhen(entry.ts);
  const search = [entry.seq, when, full, entry.source, entry.type, type, entry.text, entry.result?.outcome].join(' ').toLowerCase();
  return {
    search, entry, seq: entry.seq, cat: rowCategory(entry), tone: entry.tone, when,
    source: run ? 'run' : instanceLabel(entry.source, s, { short: true }),
    sourceFull: run || full === entry.source ? full : `${full} (${entry.source})`, type,
  };
}

export function matchingRows(rows, source, query) {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!source && !terms.length) return rows;
  return rows.filter(r => (!source || r.entry.source === source) && terms.every(t => r.search.includes(t)));
}

export function logCounts(s) {
  const counts = { all: 0, handoffs: 0, tools: 0, results: 0 };
  for (const e of s?.log ?? []) {
    counts.all += 1;
    if (e.category in counts) counts[e.category] += 1;
  }
  return counts;
}

export function createLog() {
  const listeners = new Set();
  let snap = { s: null, counts: logCounts(null), reveal: 0, inspection: null };
  let tail;
  const notify = () => { for (const fn of listeners) fn(); };
  return {
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    render(s) {
      if (s && s === snap.s && tail === s.log?.at(-1) && s.log?.length === snap.counts.all) return;
      tail = s?.log?.at(-1);
      const inspection = s?.runId === snap.s?.runId ? snap.inspection : null;
      snap = { ...snap, s, counts: logCounts(s), inspection };
      notify();
    },
    inspect(source) {
      snap = { ...snap, inspection: source ? { source } : null };
      notify();
    },
    // back on screen (its tab, or the dashboard): the follower goes to the newest row, a reader to their place
    reveal() {
      snap = { ...snap, reveal: snap.reveal + 1 };
      notify();
    },
  };
}

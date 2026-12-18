// Run line (status, elapsed, connection, key figures), alert bar and mailboxes, as a store without the DOM: the
// dashboard island (visualizer/src/dashboard/) draws its snapshot. The milestones are the cards of the board.
// What still sits in the older page beside it (the No-run section, body[data-run] and the page announcer) is
// written here by id until those parts move.
import {
  PARTICIPANTS, displayName, theName, totals, humanNeeded, lanesOf, isBusy, workflowOf, workflowText, stepNames, customRoles,
  breakerTitle, checkView, stalledText, TRIP_WORD,
} from './state.js';
import { formatTokens, formatCost, formatDuration, formatWhen, runElapsed, plural } from './format.js';
import { statusTone, setTone } from './status-tone.js';

const STATUS_PILL = {
  idle: ['○', 'Idle'], planning: ['◐', 'Planning'], running: ['●', 'Running'], paused: ['■', 'Paused'],
  finished: ['✓', 'Finished'], aborted: ['✕', 'Aborted'], failed: ['✕', 'Failed'], exited: ['✕', 'Exited'],
};
// 'Connected', not 'Live': the word sits beside the run's status and must not read as the run being alive
const MODE_LABEL = { connecting: 'Connecting', live: 'Connected', reconnecting: 'Reconnecting', unavailable: 'Unavailable', demo: 'Demo' };
// a quiet stream needs no run line until a run exists
const QUIET_MODES = new Set(['live', 'demo']);

const $ = (id) => document.getElementById(id);

// The breaker tile. A run with the progress check shows the last check of the milestone that tripped or is current:
// its cycle, verdict and reason, the cycles without progress against the limit and the tokens against the budget.
// An older run keeps the failed-cycle meter. -> { label, value, sub, reason, filled, of, tripped, progress }
export function breakerTile(s) {
  const tripped = s?.breaker === 'tripped';
  const ms = s?.milestones ?? [];
  const find = (id) => ms.find((x) => x.id === id);
  // the one that tripped, else the current one, else the parallel lane that was checked last
  const latest = (s?.activeMilestoneIds ?? []).map(find).filter((x) => x?.progressCheck).sort((a, b) => b.progressCheck.seq - a.progressCheck.seq)[0];
  const current = find(s?.currentMilestoneId);
  const m = find(s?.trip?.milestoneId) ?? (current?.progressCheck ? current : latest ?? current);
  const check = checkView(m);
  const cause = tripped ? s.trip?.cause : null;
  if (check) {
    const c = m.progressCheck;
    const parallel = (s.activeMilestoneIds?.length ?? 0) > 1;
    return {
      label: 'Progress', value: cause ? TRIP_WORD[cause] : tripped ? 'Tripped' : check.word,
      sub: [`${parallel ? `${m.id} ` : ''}cycle ${check.cycle ?? s.cycle}`, check.meter].filter(Boolean).join(' · '),
      reason: [check.how && `${check.word}, ${check.how}`, check.reason].filter(Boolean).join(': '),
      filled: c.stalledCycles ?? 0, of: c.maxStalledCycles ?? s.maxStalledCycles ?? 0, tripped, progress: true,
    };
  }
  if (s?.maxStalledCycles) {
    return {
      label: 'Progress', value: cause ? TRIP_WORD[cause] : tripped ? 'Tripped' : 'Closed',
      sub: stalledText({ stalledCycles: 0, maxStalledCycles: s.maxStalledCycles }), reason: '', filled: 0, of: s.maxStalledCycles, tripped, progress: false,
    };
  }
  const max = Math.max(1, s?.maxFailedCycles ?? 3);
  const failed = s?.failedCycles ?? 0;
  return { label: 'Breaker', value: tripped ? 'Tripped' : 'Closed', sub: `${failed}/${max} failed`, reason: '', filled: failed, of: max, tripped, progress: false };
}

// hasRun(): whether the chat on screen has a run, for a chat whose runs the reducer state does not hold (a
// pipeline chat); null: the state says.
export function createDashboard({ hasRun = () => null } = {}) {
  const listeners = new Set();
  let snap = null;
  let mode = 'connecting';
  let modeInfo = {};
  let state = null;
  let more = false;
  let announced = '';
  let elapsed = '-';
  // where a human answers: 'terminal' | 'here' (control API answer panel) | 'exited' (the run process died)
  let humanWhere = 'terminal';
  const notify = () => { for (const fn of listeners) fn(); };

  function alertOf(s) {
    const where = humanWhere === 'here' ? '' : ' in the orchestrator terminal';
    let a = null;
    if (humanNeeded(s) && humanWhere === 'exited') {
      a = { tone: 'critical', title: 'Run process exited while waiting for a human', detail: s.hitl?.reason ?? '' };
    } else if (humanNeeded(s) && breakerTitle(s)) {
      a = { tone: 'critical', kind: 'human', title: breakerTitle(s),
        detail: [`Human input required${where}.`, s.hitl?.reason].filter(Boolean).join(' ') };
    } else if (humanNeeded(s) && s.breaker === 'tripped') {
      a = { tone: 'critical', kind: 'human', title: `Circuit breaker tripped - human input required${where}`,
        detail: s.hitl?.reason ?? `${s.failedCycles}/${s.maxFailedCycles} consecutive failed cycles` };
    } else if (humanNeeded(s)) {
      a = { tone: 'critical', kind: 'human', title: `Paused - human input required${where}`, detail: s.hitl?.reason ?? '' };
    } else if (s?.status === 'exited') {
      const code = s.exit?.exitCode;
      a = { tone: 'critical', title: `Run process exited${code === null || code === undefined ? '' : ` with code ${code}`} before the run finished`,
        detail: 'No run_finished was recorded. The last state the run reported is shown; nothing is running any more.' };
    } else if (s?.result === 'aborted' || s?.result === 'failed') {
      // the Chat view leaves this one out as well: the reply and its outcome line say it
      a = { tone: 'critical', kind: 'ended', title: `Run ${s.result}`, detail: s.summary ?? '' };
    } else if (s?.result) {
      // the Chat view leaves this one out: its reply and the run line already say it
      a = { tone: 'info', kind: s.result === 'success' ? 'finished' : 'attention', title: `Run finished - ${s.result}`, detail: s.summary ?? '' };
    } else if (s?.breaker === 'tripped') {
      a = { tone: 'info', title: `${breakerTitle(s) ?? 'Circuit breaker tripped'} - resuming`, detail: s.lastDecision ? `Decision: ${s.lastDecision.decision}` : '' };
    } else if (modeInfo.error) {
      a = { tone: 'info', title: mode === 'unavailable' ? 'Chat stream unavailable' : 'Demo unavailable', detail: modeInfo.error };
    }
    return a && { ...a, kind: a.kind ?? 'attention', role: a.tone === 'critical' ? 'alert' : 'status' };
  }

  function figsOf(s) {
    const ms = s?.milestones ?? [];
    const passed = ms.filter((m) => m.status === 'passed').length;
    const skipped = ms.filter((m) => m.status === 'skipped').length;
    const active = (s?.activeMilestoneIds ?? []).map((id) => ms.find((m) => m.id === id)).filter(Boolean);
    const cur = ms.find((m) => m.id === s?.currentMilestoneId);
    // parallel pipelines: one scalar "current" milestone would hide the others
    const current = active.length > 1 ? {
      value: `${active.length} in parallel`, title: active.map((m) => `${m.id}: ${m.title}`).join('\n'),
      sub: `${active.map((m) => m.id).join(', ')}${s.execution?.maxParallel ? ` · max ${s.execution.maxParallel}` : ''}`,
    } : {
      value: cur ? `${cur.id} · ${cur.title}` : '-', title: cur ? cur.title : '',
      sub: cur ? `cycle ${s.cycle} · ${s.milestoneIndex + 1} of ${s.milestoneTotal || ms.length}` : '-',
    };
    const br = breakerTile(s);
    const t = s ? totals(s) : { runs: 0, durationMs: 0 };
    // the usage counts every model call as it is reported; the agents' totals only move when a turn has ended
    const u = s?.usage ?? { tokens: 0, input: 0, output: 0, cost: 0, calls: 0 };
    const simulated = s?.execution?.simulated === true;
    return {
      simulated,
      milestones: {
        value: ms.length ? `${passed}/${ms.length}` : '-',
        sub: ms.length ? (skipped ? `passed · ${skipped} skipped` : 'passed') : (s?.runId ? 'planning' : 'no plan'),
        bar: ms.slice(0, 12).map((m) => (m.status === 'passed' ? 'full' : m.status === 'active' ? 'half' : ['skipped', 'blocked', 'interrupted'].includes(m.status) ? 'skip' : 'none')),
      },
      // between milestones, or after the last one, there is nothing current to show
      current: { ...current, shown: active.length > 1 || Boolean(cur) },
      breaker: { label: br.label, value: br.value, critical: br.tripped, progress: br.progress, sub: br.sub, reason: br.reason,
        meter: Array.from({ length: Math.min(br.of, 10) }, (_, i) => (i < br.filled ? 'full' : 'none')) },
      tokens: { n: u.tokens, text: formatTokens(u.tokens), sub: `in ${formatTokens(u.input)} · out ${formatTokens(u.output)}` },
      cost: { n: simulated ? null : u.cost, text: simulated ? 'Simulated' : formatCost(u.cost), sub: `${plural(t.runs, 'agent run')} · ${plural(u.calls, 'model call')}` },
      durationSub: `agent time ${t.durationMs ? formatDuration(t.durationMs) : '-'}`,
      // the gates the engine reported for the run (an older run: the tests alone)
      workflow: s?.runId ? workflowText(workflowOf(s), stepNames(s)) : '-',
      workflowTitle: s?.runId ? `Gates after each developer turn${s.workflow ? '' : ' (not reported: an older run)'}` : '',
    };
  }

  function mailOf(s) {
    const ids = [...PARTICIPANTS.slice(0, -1), ...customRoles(s).map((r) => r.id), 'human'];
    // an inbox nobody wrote to says nothing: only the ones that hold a message are listed
    const boxes = s?.runId ? ids.filter((id) => s.mailboxes?.[id]) : [];
    return boxes.map((id) => {
      const m = s.mailboxes[id];
      // "from the Planner to the Developer (m2)"
      const inst = m.instance && m.instance !== id ? ` to ${theName(m.instance, s)}` : '';
      return {
        id, read: Boolean(m.read), time: formatWhen(m.ts), timeTitle: m.ts ?? '',
        // the file is the hive's business: it is the title of the name, not a column
        to: displayName(id, s), toTitle: m.file || `${id}/inbox.md`,
        kind: m.kind, kindLabel: String(m.kind ?? 'note').replace('_', ' '),
        meta: `from ${theName(m.from, s)}${inst}${m.read ? ' · read' : ' · unread'}`, summary: m.summary,
      };
    });
  }

  function announce(s) {
    const parts = [
      s?.status && `Run status ${s.status}`,
      s?.breaker === 'tripped' && (s.trip?.cause ? `circuit breaker tripped: ${TRIP_WORD[s.trip.cause].toLowerCase()}` : 'circuit breaker tripped'),
      (s?.activeMilestoneIds?.length ?? 0) > 1 ? `${s.activeMilestoneIds.length} milestones in parallel` : s?.currentMilestoneId && `milestone ${s.currentMilestoneId}`,
      s?.result && `result ${s.result}`,
    ].filter(Boolean);
    const text = parts.join(', ');
    if (text === announced) return;
    announced = text;
    const node = $('announcer');
    if (node) node.textContent = text;
  }

  // the older page around the island (see the top of the file)
  function shell(s) {
    document.body.dataset.run = (hasRun() ?? Boolean(s?.runId)) ? 'yes' : 'none';
    const empty = $('empty');
    if (empty) empty.hidden = Boolean(s?.runId) || mode === 'demo';
  }

  // the gist beside the Agents heading; the folder the agents work in is the tooltip: the project in the chat
  // header already names it
  function agentsAside(s) {
    const lanes = s?.runId ? lanesOf(s) : [];
    const activeAgents = !s?.runId ? 0 : lanes.length ? lanes.filter(isBusy).length
      : Object.values(s.agents).filter((a) => a.status === 'working' || a.status === 'thinking').length;
    return { text: !s?.runId ? 'idle' : s.result || s.status === 'exited' ? '' : `${activeAgents} active`, title: s?.workspace ?? '' };
  }

  function draw() {
    const s = state;
    const [glyph, label] = STATUS_PILL[s?.status ?? 'idle'] ?? STATUS_PILL.idle;
    const runTitle = s?.runId ? `Run ${s.runId}${s.workspace ? ` in ${s.workspace}` : ''}` : 'No run yet';
    snap = {
      hidden: !s?.runId && QUIET_MODES.has(mode), run: Boolean(s?.runId),
      pill: { status: s?.status ?? 'idle', tone: statusTone(s?.status ?? 'idle'), glyph, label, title: runTitle },
      elapsed,
      conn: { mode, label: MODE_LABEL[mode] ?? String(mode), title: modeInfo.error ?? modeInfo.reason ?? (mode === 'live' ? 'Connected: streaming GET /events' : MODE_LABEL[mode] ?? '') },
      figs: figsOf(s), more, request: s?.request || '-', runId: s?.runId ?? 'no run', runTitle,
      alert: alertOf(s), mail: mailOf(s), agentsAside: agentsAside(s),
    };
    notify();
  }

  function render(s) {
    state = s;
    shell(s);
    announce(s);
    elapsed = elapsedText();
    draw();
  }

  function elapsedText() {
    if (!state) return '-';
    const ms = runElapsed(state, { ticking: mode === 'live' && ['planning', 'running', 'paused'].includes(state.status) });
    return ms === null ? '-' : formatDuration(ms);
  }

  return {
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    render,
    setMode(next, info = {}) {
      mode = next;
      modeInfo = info;
      render(state);
    },
    tick() {
      if (!state) return;
      const next = elapsedText();
      if (next === elapsed) return;
      elapsed = next;
      snap = { ...snap, elapsed };
      notify();
    },
    setHumanWhere(next) {
      if (next === humanWhere) return;
      humanWhere = next;
      render(state);
    },
    toggleMore() {
      more = !more;
      snap = { ...snap, more };
      notify();
    },
  };
}

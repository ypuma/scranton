// Instance lanes under the role overview, or role activity for JSON runs without instances:
// with its own status, what it is doing now, the live text and recent files under it, its worktree, sandbox and
// session, and a shortcut into the message composer. A store without the DOM; the Dashboard island draws it.
import { lanesOf, isLive, isBusy, laneGate, instanceLabel, roleTitle, aboutAgent } from './state.js';
import { STATUS_GLYPH, GATE_GLYPH } from './pipeline.js';
import { plural } from './format.js';
import { teamAgents } from './activity-model.js';
import { statusTone } from './status-tone.js';

const short = (id) => (id && id.length > 8 ? id.slice(0, 8) : id);

// The run-wide execution line: what the engine reported in run_started, never what the form asked for.
export function executionBadges(execution, { simulated = false } = {}) {
  const out = [];
  if (simulated || execution?.simulated) out.push(['simulated', 'Demo run with a scripted model; no model and no sandbox boundary', 'quiet']);
  if (!execution) return out;
  if (execution.lead) out.push(['orchestrator-led', 'The Planner leads the whole run as one session and steers the other agents', '']);
  if (execution.maxParallel) out.push([`max ${execution.maxParallel} parallel`, 'Milestone pipelines that may run at the same time', '']);
  if (execution.isolation) out.push([execution.isolation === 'worktree' ? 'worktrees' : execution.isolation, 'Isolation of each instance', '']);
  const sb = execution.sandbox;
  if (execution.trustedHost) {
    out.push(['trusted host', 'No sandbox: agent commands run directly on this computer', 'loud']);
  } else if (sb?.mode && !(simulated || execution.simulated)) {
    out.push([sb.mode, [sb.image && `image ${sb.image}`, sb.network && `network ${sb.network}`].filter(Boolean).join(' · ') || `sandbox ${sb.mode}`, '']);
  }
  return out;
}

// Badges of one lane, as the instance reported them.
export function laneBadges(inst, { simulated = false } = {}) {
  const out = [];
  const wt = inst.worktree;
  if (wt?.mode === 'worktree') out.push(['worktree', [wt.dir, wt.ref && `@ ${wt.ref}`].filter(Boolean).join(' ') || 'Isolated worktree', '']);
  else if (wt?.mode === 'shared') out.push(['shared', 'Works directly in the shared workspace', 'quiet']);
  const sb = inst.sandbox;
  if (simulated) {
    out.push(['simulated', 'Demo instance: scripted model, no sandbox boundary', 'quiet']);
  } else if (sb?.mode === 'host') {
    out.push(['host', 'Trusted host: no sandbox boundary', 'loud']);
  } else if (sb?.mode) {
    out.push([sb.mode, [sb.image && `image ${sb.image}`, sb.network && `network ${sb.network}`].filter(Boolean).join(' · ') || `sandbox ${sb.mode}`, '']);
  }
  if (inst.sessionId) out.push([`session ${short(inst.sessionId)}`, `Session ${inst.sessionId} (kept across retries)`, '']);
  return out;
}

export function createLanes() {
  const listeners = new Set();
  let runMode = null;
  let canMessage = () => false;
  let snap = { hidden: true, heading: 'Instance lanes', serial: false, exec: null, rows: [] };
  const notify = () => { for (const fn of listeners) fn(); };

  // doing: the instance's entry in the run view (what it does now, in the words the rail and the board use)
  function row(inst, simulated, s, doing, serial) {
    // "Developer · m1"; the instance id and what the agent does are a hover away
    const label = doing?.name ?? instanceLabel(inst.id, s);
    // a settled gate lane says its own result for the cycle instead of the keyword it finished with
    const gate = serial || isBusy(inst) || ['starting', 'error', 'blocked'].includes(inst.status) ? null : laneGate(s, inst);
    const act = doing?.line ?? inst.activity;
    // a custom gate says the title the run gave it
    const role = doing?.role ?? roleTitle(inst.agent, s);
    return {
      id: inst.id, status: inst.status, agent: inst.agent ?? '', live: isLive(inst), glyph: STATUS_GLYPH[inst.status] ?? '○',
      label, nameTitle: [label, doing?.about ?? aboutAgent(inst.id, s)].filter(Boolean).join(': '), role,
      gate: gate ? { result: gate.result, text: `${GATE_GLYPH[gate.result] ?? ''} ${gate.label}${gate.cycle ? ` · cycle ${gate.cycle}` : ''}`, title: [gate.label, gate.keyword].filter(Boolean).join(' · ') } : null,
      activity: act || '', badges: laneBadges(inst, { simulated }), tone: statusTone(inst.status),
      message: !serial && canMessage(inst.id), doing: doing ?? null,
    };
  }

  // view: the run view of the run on screen (activity-model.js); without one the lanes say what the state says
  function render(s, view = null) {
    const lanes = s?.runId ? lanesOf(s) : [];
    const agents = view?.agents ?? teamAgents(s);
    const doing = new Map(agents.map((a) => [a.id, a]));
    const serial = !lanes.length;
    const rows = serial ? agents.map((a) => ({ ...s.agents[a.id], id: a.id, agent: a.agent })) : lanes;
    const simulated = runMode === 'demo' || Boolean(s?.execution?.simulated);
    const hidden = !rows.length && !s?.execution;
    const busy = rows.filter((i) => i.status === 'working' || i.status === 'thinking').length;
    const problems = rows.filter(i => ['blocked', 'error', 'failed'].includes(i.status)).length;
    const gist = [serial ? plural(rows.length, 'role') : plural(lanes.length, 'instance'), busy + ' busy', problems && problems + ' need attention'].filter(Boolean).join(' · ');
    const slots = hidden ? '' : s.execution?.maxParallel ? `${s.activeMilestoneIds.length}/${s.execution.maxParallel} milestone slots` : `${s.activeMilestoneIds.length} active milestones`;
    snap = {
      runId: s?.runId, hidden, heading: serial ? 'Role activity' : 'Instance lanes', serial,
      // the gist first; the slots and the badges after it are detail the folded section leaves out
      exec: hidden ? null : {
        gist, problems,
        detail: serial ? '' : ` · ${slots}`, badges: executionBadges(s.execution, { simulated }),
      },
      rows: hidden ? [] : rows.map((i) => row(i, simulated, s, doing.get(i.id), serial)),
    };
    notify();
  }

  return {
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    render,
    setRunMode(next) {
      runMode = next;
    },
    setMessageable(fn) {
      canMessage = fn;
    },
  };
}

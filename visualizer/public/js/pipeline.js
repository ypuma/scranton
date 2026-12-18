// Pipeline panel: Human -> Planner -> Developer -> the run's gate stages, and the message animation for hive_write,
// as a store without the DOM; the island (visualizer/src/flow/) draws it and runs the animation. A parallel stage is
// one column of stacked cards; roles the run does not use have no card. A custom gate gets its card from
// run_started.roles the first time a run uses it.
import { isFailKeyword, displayName, roleTitle, roleDescription, theName, humanNeeded, roleView, workflowOf, gateView, workflowText, stepNames, settledStatus } from './state.js';
import { formatTokens, formatCost, plural, stripBidi } from './format.js';
import { resultLabel, tracked } from './tool-results.js';
import { statusTone } from './status-tone.js';

// a column count from which the row needs more room than a single gate stage did
export const WIDE_COLUMNS = 4;
// past five columns (custom gates each in a stage of their own) the row goes vertical earlier still
export const MANY_COLUMNS = 6;
export const STATUS_GLYPH = {
  idle: '○', thinking: '◐', working: '●', waiting: '○', blocked: '■', error: '✕', done: '✓',
  starting: '◌', finished: '✓', failed: '✕', aborted: '✕', stopped: '–', cancelled: '–', interrupted: '✕', unused: '○',
};
export const GATE_GLYPH = { passed: '✓', failed: '✕', blocked: '■', error: '✕' };
// A keyword in the pieces it may wrap between: each ends with its underscore ("REPORT_", "READY").
export function keywordParts(keyword) {
  return String(keyword).split(/(?<=_)/);
}

// The pipeline's columns for a run: [['michael'], ['dwight'], ...its gate stages].
export function pipelineColumns(state) {
  return [['michael'], ['dwight'], ...workflowOf(state?.runId ? state : null).map((stage) => [...stage])];
}

// What a gate that has not run yet waits for: the developer, or the stage before its own. Short enough for two lines
// of the narrowest card; the column it sits in already says which stage it is. names: stepNames of the run.
export function waitsFor(cols, id, names = null) {
  const i = cols.findIndex((ids) => ids.includes(id));
  if (i < 2) return null;
  return i === 2 ? `Waits for ${theName('dwight')}` : `After ${workflowText([cols[i - 1]], names).toLowerCase()}`;
}

// What one card says. -> { id, name, nameTitle, role, lanes, roleTitle, status, tone, active, glyph, gate, activity,
// more, keyword, tool, figures }
function cardView(s, id, cols, names) {
  const hasRun = Boolean(s?.runId);
  const a = hasRun ? roleView(s, id) : null;
  // once the run is over a card says how its role ended: done, failed, stopped, or never used
  const status = hasRun ? settledStatus(s, a, { role: true }) : 'idle';
  const name = displayName(id, s);
  // the lane count is said again by the lanes list, so a crowded row drops it (styles.css)
  const lanes = a?.lanes ? plural(a.lanes, 'lane') : '';
  // a settled gate says the result of the lane the card speaks for, once; a busy or failing card says what it does
  const g = hasRun && !['thinking', 'working', 'starting', 'error', 'blocked'].includes(status) ? gateView(s, id, a.focus) : null;
  const fresh = status === 'idle' && !a?.lanes && !a?.totals.runs;
  let activity = hasRun ? (a?.tool ? `${a.activity} · ${a.tool.tool} ${a.tool.detail}` : a?.activity) : 'Idle';
  if (fresh) activity = waitsFor(cols, id, names) ?? activity;
  if (status === 'unused') activity = 'Not used in this run';
  else if (status === 'stopped') activity = 'Stopped with the run';
  // the status word already says it ("Idle", "m1: Idle")
  if ([status, a?.status].includes(activity?.replace(/^[\w.-]+: /, '').toLowerCase())) activity = '';
  const where = g ? [g.milestoneId, g.cycle && `cycle ${g.cycle}`].filter(Boolean).join(' · ') : '';
  // the meta line: what is known and nothing else. It is the summary of a disclosure: closed it says the keyword
  // and the totals, opened every part, labelled. A gate result already names the keyword.
  const keyword = hasRun && a?.lastKeyword && !g ? a.lastKeyword : '';
  const t = hasRun ? a?.totals : null;
  const cost = s?.execution?.simulated ? 'Demo' : formatCost(t?.cost ?? 0);
  if (status === 'done' && activity === 'Done for this run' && keyword) activity = keyword.toLowerCase().replace(/_/g, ' ');
  return {
    id, name,
    // what the agent does, in full, is a hover away
    nameTitle: [name, roleDescription(id, s)].filter(Boolean).join(': '),
    role: roleTitle(id, s), lanes, roleTitle: [roleTitle(id, s), lanes].filter(Boolean).join(' · '),
    status, tone: statusTone(status), active: status === 'working' || status === 'thinking', glyph: STATUS_GLYPH[status] ?? '○',
    gate: g ? { result: g.result, verdict: `${GATE_GLYPH[g.result] ?? ''} ${g.label}`, where, title: [g.label, g.keyword, where].filter(Boolean).join(' · ') } : null,
    activity: g ? '' : activity || '',
    // nothing to tell before the first run
    more: Boolean(t?.runs || tracked(a?.lastTool)),
    keyword: keyword ? { parts: keywordParts(keyword), bad: Boolean(isFailKeyword(s, id, keyword) || a.lastExitCode) } : null,
    tool: hasRun && a?.lastTool ? { name: a.lastTool.tool, detail: tracked(a.lastTool)
      ? [a.lastTool.detail, resultLabel(a.lastTool.result)].filter(Boolean).join(' · ') : a.lastTool.detail } : null,
    figures: t ? [plural(t.runs, 'run'), `${formatTokens(t.input + t.output)} tok`, cost] : ['0 runs', '0 tok', cost],
  };
}

export function createPipeline() {
  const listeners = new Set();
  // 'exited' (set by the control panel): the run process died, nobody can answer its pause
  let humanWhere = 'terminal';
  let state = null;
  let message = null;
  let seq = 0;
  let epoch = 0;
  let snap = null;
  const notify = () => { for (const fn of listeners) fn(); };

  function humanOf(s) {
    const orphaned = humanNeeded(s) && humanWhere === 'exited';
    const needed = humanNeeded(s) && !orphaned;
    return { state: needed ? 'needed' : 'standby', glyph: needed ? '■' : orphaned ? STATUS_GLYPH.error : '○', note: needed ? 'input needed' : orphaned ? 'process exited' : 'standby' };
  }

  function draw() {
    const s = state;
    const cols = pipelineColumns(s);
    const names = stepNames(s);
    const cards = {};
    for (const ids of cols) for (const id of ids) cards[id] = cardView(s, id, cols, names);
    snap = {
      cols, cards, human: humanOf(s), message, epoch,
      // a parallel stage is a labelled group of stacked cards
      stages: cols.map((ids, i) => (ids.length > 1 ? `Stage ${i - 1}, in parallel: ${workflowText([ids], names)}` : null)),
      stacked: cols.some((ids) => ids.length > 1), wide: cols.length >= WIDE_COLUMNS, many: cols.length >= MANY_COLUMNS,
    };
    notify();
  }
  draw();

  return {
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    render(s) {
      state = s;
      draw();
    },
    setHumanWhere(next) {
      if (next === humanWhere) return;
      humanWhere = next;
      snap = { ...snap, human: humanOf(state) };
      notify();
    },
    // a hive_write or chat message travels from one card to another (the island draws it)
    animateMessage(from, to, kind) {
      if (from === to) return;
      seq += 1;
      message = { seq, from, to, kind: stripBidi(kind ?? 'message').replace('_', ' ') };
      snap = { ...snap, message };
      notify();
    },
    // another run: the messages still travelling are gone
    clear() {
      epoch += 1;
      snap = { ...snap, epoch };
      notify();
    },
  };
}

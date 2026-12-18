// The Skills drawer of a project (docs/guide/skills.md) without the DOM, opened from the project's actions in the
// sidebar next to Dreams. It reads GET /api/projects/:id/skills and, once History is opened, .../skills/journal, and
// posts the actions of docs/CONTROL.md "Project skills". The routes exist only on a Registry server, so without one
// the drawer never opens and nothing is asked. Every action is followed by a fresh read: what is shown is what the
// server reports, also after a refusal. Skill titles, bodies, reasons, journal values and gap details are written by
// a model: the view shows them as text only. The words follow `scranton skills` (src/core/skills-cli.js).
import { CLIENT_HEADERS, clip } from './control.js';
import { sendJson } from './control-panel.js';
import { formatWhen, stripBidi } from './format.js';

export const MODES = Object.freeze([
  { value: 'auto', label: 'auto', meaning: 'Records outcomes, proposes skills for measured gaps and starts them as trials.' },
  { value: 'propose', label: 'propose', meaning: 'Like auto, but new skills wait as proposed until you approve them.' },
  { value: 'observe', label: 'observe', meaning: 'Records outcomes only; skills are measured but not shown.' },
]);
export const COST_NOTE = "After a real run ends, a learning cycle can make one model call on the planner's account, which uses its tokens, money or subscription quota.";
export const JOURNAL_LIMIT = 20;
export const POLL_MS = 5000;
const STATES = ['proposed', 'trial', 'active', 'retired'];
const NO_ANSWER = 'The server did not answer. Is it still running?';
const UNREADABLE = 'The server sent a Skills answer this page cannot read.';
const LINE_MAX = 400;
const DONE = {
  on: 'Learning is on.', off: 'Skill learning is off. Nothing is recorded or shown; records and skills are kept.',
  approve: 'Approved: the skill starts as a trial.', reject: 'Rejected: the skill is retired.', disable: 'Disabled: the skill is retired.',
  lock: 'Locked: the skill is not changed automatically.', unlock: 'Unlocked.', rollback: 'Rolled back. The rollback is a new revision of its own.',
};
const LABEL = { on: 'Turning learning on', off: 'Turning learning off', approve: 'Approve', reject: 'Reject', disable: 'Disable', lock: 'Lock', unlock: 'Unlock', rollback: 'Rollback' };
const BUSY = { on: 'Turning learning on...', off: 'Turning learning off...', approve: 'Approving...', reject: 'Rejecting...', disable: 'Disabling...', lock: 'Locking...', unlock: 'Unlocking...', rollback: 'Rolling back...' };

export const skillsUrl = (projectId, journal = false) => `/api/projects/${encodeURIComponent(projectId)}/skills${journal ? `/journal?limit=${JOURNAL_LIMIT}` : ''}`;
// model or server text on one line, without controls that could reorder or hide what is shown
const text = (v) => stripBidi(String(v ?? '')).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]/g, ' ');
const line = (v, max = LINE_MAX) => clip(text(v), max);
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const plural = (k, one, many) => `${k} ${k === 1 ? one : many}`;

// Six-digit posteriors and call means read as noise; the journal keeps the exact values.
const round = (v, digits) => num(Math.round(Number(v) * 10 ** digits) / 10 ** digits);

// as `scranton skills status` words it: "clean 8/14 vs 4/16, P=0.959", and P only when both arms have runs
export function evidenceText(e) {
  const t = e?.treatment, c = e?.control;
  if (!t || !c || !(num(t.n) + num(c.n))) return 'no evidence yet';
  const both = num(t.n) && num(c.n);
  const calls = both && e.calls_t != null && e.calls_c != null ? `; model calls per run ${round(e.calls_t, 2)} vs ${round(e.calls_c, 2)}` : '';
  return `clean ${num(t.clean)}/${num(t.n)} vs ${num(c.clean)}/${num(c.n)}${both ? `, P=${round(e.p_better, 3)}` : ', no comparison yet'}${calls}`;
}

export function gapText(g) {
  return `${line(g.kind)} ${line(g.situation)}${g.signal ? ` / ${line(g.signal)}` : ''}: ${num(g.hits)} of ${num(g.runs)} runs${g.skill ? ` (skill ${line(g.skill)})` : ''}${Array.isArray(g.skills) && g.skills.length ? ` (skills ${g.skills.map((x) => line(x)).join(', ')})` : ''}`;
}

// the last background cycle, as `scranton pipeline` prints it after a run
export function lastLearnText(l) {
  if (!l || typeof l !== 'object') return '';
  const when = l.at ? ` (${formatWhen(l.at)})` : '';
  if (!l.ok) return `Last learning cycle${when} failed: ${line(l.error || 'no reason given')}`;
  const r = l.result && typeof l.result === 'object' ? l.result : {};
  const list = (v) => (Array.isArray(v) ? v : []).map((x) => line(typeof x === 'string' ? x : x?.skill ?? x?.id ?? x?.reason ?? JSON.stringify(x)));
  const parts = [];
  if (list(r.admitted).length) parts.push(`admitted ${list(r.admitted).join(', ')}`);
  if (Array.isArray(r.rejected) && r.rejected.length) parts.push(`proposal rejected (${r.rejected.map((x) => line(x?.reason ?? 'unknown')).join(', ')})`);
  if (r.skipped) parts.push(`no new proposal: ${line(r.skipped)}`);
  if (!parts.length) parts.push('no new proposal');
  for (const name of ['promoted', 'retired']) if (list(r[name]).length) parts.push(`${name} ${list(r[name]).join(', ')}`);
  return `Last learning cycle${when}: ${parts.join('; ')}`;
}

export function journalText(r) {
  const rest = Object.entries(r).filter(([k]) => !['ts', 'revision', 'action', 'by'].includes(k))
    .map(([k, v]) => `${line(k, 60)}=${line(typeof v === 'string' ? v : JSON.stringify(v), 200)}`);
  return `r${num(r.revision)} ${r.ts ? formatWhen(r.ts) : '--:--:--'} ${line(r.action, 60)} by ${line(r.by, 60)}${rest.length ? ` ${rest.join(' ')}` : ''}`;
}

// status: HTTP code (0 = no answer); data: the server's JSON body
export function skillsError(status, data) {
  const msg = typeof data?.error === 'string' ? line(data.error) : '';
  if (status === 0) return NO_ANSWER;
  if (status === 404) return msg && msg !== 'Not found' ? msg : 'This server does not offer Skills for this project, or the project is gone.';
  if (status === 503) return msg || 'The Pipeline engine is not available.';
  return msg ? `${msg} (HTTP ${status})` : `The request failed (HTTP ${status}).`;
}

// -> { kind, text } of the three states of docs/guide/skills.md
export function stateOf(doc) {
  if (doc.recording) return { kind: 'recording', text: 'Recording run outcomes; learning is off' };
  if (doc.status.mode === 'off') return { kind: 'off', text: 'Off — nothing is recorded or shown' };
  return { kind: 'on', text: `Learning on — mode ${line(doc.status.mode, 40)}` };
}

function parse(data) {
  if (!data || typeof data !== 'object' || typeof data.status !== 'object' || !data.status) return null;
  const s = data.status;
  if (!Number.isSafeInteger(s.revision) || s.revision < 0 ||
    !['auto', 'propose', 'observe', 'off'].includes(s.mode) || !Array.isArray(s.skills)) return null;
  return {
    enabled: data.enabled === true, recording: data.recording === true, learning: data.learning === true,
    lastLearn: data.lastLearn && typeof data.lastLearn === 'object' ? data.lastLearn : null,
    status: {
      mode: typeof s.mode === 'string' ? s.mode : '', revision: num(s.revision), experience: num(s.experience), counts: s.counts && typeof s.counts === 'object' ? s.counts : {},
      skills: Array.isArray(s.skills) ? s.skills.filter((x) => x && typeof x === 'object' && typeof x.id === 'string') : [],
      gaps: Array.isArray(s.gaps) ? s.gaps.filter((x) => x && typeof x === 'object') : [],
    },
  };
}

function skillView(s, locked) {
  const status = STATES.includes(s.status) ? s.status : line(s.status, 20);
  const live = status === 'trial' || status === 'active';
  const actions = status === 'proposed' ? [{ name: 'approve', label: 'Approve' }, { name: 'reject', label: 'Reject' }]
    : live ? [{ name: 'disable', label: 'Disable' }, s.locked ? { name: 'unlock', label: 'Unlock' } : { name: 'lock', label: 'Lock' }] : [];
  return {
    id: s.id, title: line(s.title || s.id, 120), status, locked: s.locked === true,
    reason: status === 'retired' && s.reason ? line(s.reason) : '',
    where: `shown in ${line(s.situation)}; measured in ${line(s.measured_in || s.situation)} on ${line(s.signal)}`,
    body: text(s.body).slice(0, 2000), evidence: evidenceText(s.evidence),
    actions: actions.map((a) => ({ ...a, disabled: locked })),
  };
}

// confirm: the shared confirm dialog; getProjects(): the sidebar's projects document; announce: the page's announcer
export function createSkillsStore({ confirm, getProjects = () => null, announce = () => {}, timers = globalThis }) {
  const listeners = new Set();
  let isOpen = false;
  let project = null;
  let doc = null;
  let loading = false;
  let loadError = '';
  let actError = '';
  let note = '';
  let busy = null;
  let gone = false;
  let mode = 'auto', dirty = false;
  let history = { open: false, loading: false, error: '', rows: null, to: null };
  // gen: bumped when the drawer closes or moves; seq: the newest status read, so an older reply never lands on a newer
  let gen = 0;
  let seq = 0;
  let jseq = 0;
  let pollTimer = 0;
  // the project's pipeline chats as the sidebar last reported them: a run that ended is a reason to read again
  let chatStatus = new Map();
  let snap = null;

  const locked = () => Boolean(busy || loadError) || gone || !doc;
  const closed = 'The project is no longer open.';
  const refresh = 'Wait for a successful refresh before changing Skills.';
  const changedPrompt = 'Skills changed since this question opened. Close it and review the current details.';
  function reviewed(body) {
    const row = body?.id && doc?.status.skills.find(s => s.id === body.id);
    return JSON.stringify([doc?.status.revision, doc?.status.mode, doc?.recording,
      row && [row.id, row.status, row.locked, row.title, row.body]]);
  }

  function compute() {
    if (!isOpen || !project) return Object.freeze({ open: false, project: '', loading: false, error: '', status: '', busy: false, content: null });
    return Object.freeze({
      open: true, project: project.name, loading, busy: Boolean(busy), activeAction: busy,
      error: [actError, loadError].filter(Boolean).join(' '), stale: Boolean(loadError && doc && !gone), retry: Boolean(loadError) && !loading && !gone,
      status: busy ? BUSY[busy] : note || (loading && !doc ? 'Loading...' : ''),
      content: doc && !gone ? content() : null,
    });
  }

  function content() {
    const st = stateOf(doc), s = doc.status, dis = locked();
    const meta = [st.kind === 'recording' ? '' : `revision ${s.revision}`, plural(s.experience, 'recorded run', 'recorded runs'), doc.learning ? 'learning cycle running' : ''].filter(Boolean);
    const counts = STATES.map((k) => `${k} ${num(s.counts[k])}`).join(', ');
    const skills = s.skills.map((x) => skillView(x, dis));
    const live = skills.filter((x) => x.status !== 'retired'), retired = skills.filter((x) => x.status === 'retired');
    const last = lastLearnText(doc.lastLearn);
    const rows = history.rows ?? [];
    const choices = [...new Set(rows.map((r) => num(r.revision)))].filter((r) => r < s.revision).sort((a, b) => b - a);
    const to = choices.includes(history.to) ? history.to : choices[0] ?? null;
    return {
      state: { kind: st.kind, text: st.text, meta: meta.join(' · '), counts: st.kind === 'recording' ? '' : counts, learning: doc.learning, last, lastFailed: Boolean(doc.lastLearn && !doc.lastLearn.ok) },
      switch: {
        mode, dirty, current: st.kind === 'recording' ? 'recording' : s.mode, modes: MODES, meaning: MODES.find((m) => m.value === mode)?.meaning ?? '', cost: mode === 'observe' ? 'Observe makes no model calls for learning.' : COST_NOTE, disabled: dis,
        onLabel: st.kind === 'on' ? 'Change mode' : 'Turn learning on',
        onDisabled: dis || (st.kind === 'on' && s.mode === mode),
        offLabel: st.kind === 'recording' ? 'Stop recording' : 'Turn off', offShown: st.kind !== 'off',
      },
      skills: live, retired, retiredLabel: retired.length ? plural(retired.length, 'retired skill', 'retired skills') : '',
      skillsEmpty: live.length ? '' : retired.length ? 'No skill in use.' : 'No skills yet.',
      gaps: s.gaps.map(gapText),
      history: {
        available: doc.enabled, note: doc.enabled ? '' : 'There is no history while the project only records run outcomes.',
        open: history.open, loading: history.loading, error: history.error,
        rows: [...rows].reverse().map((r) => ({ revision: num(r.revision), text: journalText(r) })),
        empty: history.rows && !rows.length ? 'Journal is empty.' : '',
        choices: choices.map((r) => ({ value: String(r), label: `revision ${r}` })), to: to === null ? '' : String(to),
        rollbackDisabled: dis || history.loading || Boolean(history.error) || to === null,
      },
    };
  }

  function changed() {
    snap = compute();
    for (const fn of listeners) fn();
  }

  function stopPoll() {
    if (pollTimer) timers.clearTimeout(pollTimer);
    pollTimer = 0;
  }

  // only while the drawer is open and the server reports a learning cycle; the run-end signal covers the rest
  function schedulePoll() {
    stopPoll();
    if (!isOpen || !doc?.learning || gone) return;
    pollTimer = timers.setTimeout(() => {
      pollTimer = 0;
      if (globalThis.document?.hidden) return schedulePoll();
      load();
    }, POLL_MS);
  }

  async function getDoc(url) {
    try {
      const r = await fetch(url, { cache: 'no-store', headers: CLIENT_HEADERS });
      let data = null;
      try { data = await r.json(); } catch { /* empty or non-JSON body */ }
      return { ok: r.ok, status: r.status, data };
    } catch {
      return { ok: false, status: 0, data: null };
    }
  }

  function load(afterChange = false) {
    if (!isOpen || !project || gone || (busy && !afterChange)) return Promise.resolve();
    const at = gen, mine = ++seq, id = project.id;
    loading = true;
    changed();
    return getDoc(skillsUrl(id)).then((r) => {
      if (at !== gen || mine !== seq) return;
      loading = false;
      const d = r.ok ? parse(r.data) : null;
      if (d) {
        if (doc && doc.status.revision !== d.status.revision) {
          if (!afterChange) note = '';
          jseq++;
          history = { ...history, rows: null, error: '', loading: false };
        }
        doc = d;
        loadError = '';
        if (!dirty && MODES.some(m => m.value === d.status.mode)) mode = d.status.mode;
        if (!d.recording && mode === d.status.mode) dirty = false;
      } else {
        loadError = r.ok ? UNREADABLE : `Skills could not be read: ${skillsError(r.status, r.data)}`;
      }
      changed();
      schedulePoll();
      if (d && history.open && doc.enabled) loadJournal();
    });
  }

  function loadJournal() {
    if (!isOpen || !project || gone || !doc?.enabled) return Promise.resolve();
    const at = gen, mine = ++jseq;
    history = { ...history, loading: true, error: '' };
    changed();
    return getDoc(skillsUrl(project.id, true)).then((r) => {
      if (at !== gen || mine !== jseq) return;
      const list = r.data?.journal;
      const rows = r.ok && Array.isArray(list) && list.every(x => Number.isSafeInteger(x?.revision) && x.revision >= 0) ? list : null;
      history = { ...history, loading: false, rows: rows ?? history.rows, error: rows ? '' : r.ok ? UNREADABLE : `The history could not be read: ${skillsError(r.status, r.data)}` };
      changed();
    });
  }

  // Keep the old view read-only from dispatch through the authoritative reread.
  async function act(action, body = {}) {
    if (!project || gone) return { error: closed };
    if (locked()) return { error: refresh };
    const at = gen, id = project.id;
    busy = action;
    seq++;
    loading = false;
    actError = '';
    note = '';
    stopPoll();
    changed();
    const res = await sendJson('POST', skillsUrl(id), { action, ...body }, 'skills-' + doc.status.revision);
    if (at !== gen) return { error: closed };
    const error = res.ok ? '' : res.status === 412 ? 'The skill library changed. Review the current revision before trying again.'
      : LABEL[action] + ' failed: ' + skillsError(res.status, res.data);
    actError = error;
    if (res.ok) {
      note = res.data?.warning ? line(res.data.warning) : DONE[action];
      if (action === 'on') dirty = false;
    }
    await load(true);
    if (at !== gen) return { error: closed };
    busy = null;
    changed();
    if (!error) announce(note);
    return error ? { error } : {};
  }

  function ask(opts, action, body) {
    if (!project || locked()) return;
    const at = gen, before = reviewed(body);
    confirm({
      ...opts,
      action: async () => {
        if (at !== gen) return { error: closed };
        if (locked()) return { error: refresh };
        if (reviewed(body) !== before || (action === 'rollback' && (snap.content.history.rollbackDisabled ||
          Number(snap.content.history.to) !== body.to))) return { error: changedPrompt };
        return act(action, body);
      },
    });
  }

  function reset() {
    gen += 1;
    stopPoll();
    doc = null;
    loading = false;
    loadError = '';
    actError = '';
    note = '';
    busy = null;
    gone = false;
    mode = 'auto';
    dirty = false;
    history = { open: false, loading: false, error: '', rows: null, to: null };
  }

  const pipelineChats = (d, id) => new Map((d?.projects.find((p) => p.id === id)?.chats ?? []).filter((c) => c.engine === 'pipeline').map((c) => [c.id, c.status]));

  // projectId: a project of the sidebar's Registry document. -> true when the drawer opened.
  function open(projectId) {
    const d = getProjects();
    const p = d?.mode === 'registry' ? d.projects.find((x) => x.id === projectId) : null;
    if (!p) return false;
    reset();
    isOpen = true;
    project = { id: p.id, name: p.name };
    chatStatus = pipelineChats(d, p.id);
    load();
    return true;
  }

  // The sidebar's document changed: a removed project stops the drawer, a rename shows, and a Pipeline run of the
  // project that ended is read again (its outcome is recorded and a learning cycle may have started).
  function projects(d) {
    if (!isOpen || !project) return;
    const p = d?.mode === 'registry' ? d.projects.find((x) => x.id === project.id) : null;
    if (!p) {
      if (gone) return;
      gen += 1;
      stopPoll();
      busy = null;
      gone = true;
      loading = false;
      actError = note = '';
      loadError = 'That project is not in the project list any more.';
      announce(`Project ${project.name} was removed`);
      return changed();
    }
    const now = pipelineChats(d, p.id);
    const ended = [...now].some(([id, status]) => chatStatus.get(id) === 'running' && status !== 'running');
    chatStatus = now;
    if (p.name !== project.name) {
      project.name = p.name;
      changed();
    }
    if (ended) load();
  }

  function close() {
    reset();
    isOpen = false;
    project = null;
    changed();
  }

  snap = compute();
  return {
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    open, projects, close, load,
    project: () => project?.id ?? null,
    setMode(value) {
      if (locked() || !MODES.some((m) => m.value === value)) return;
      mode = value;
      dirty = value !== doc.status.mode || doc.recording;
      changed();
    },
    turnOn: () => act('on', { mode }),
    turnOff() {
      const recording = doc?.recording;
      ask({
        title: recording ? 'Stop recording run outcomes?' : 'Turn skill learning off?',
        detail: `Nothing is recorded or shown for ${project?.name ?? 'this project'} any more and no learning cycle runs. Recorded runs and skills are kept; turning learning on again uses them.`,
        ok: recording ? 'Stop recording' : 'Turn off',
      }, 'off');
    },
    approve: (id) => act('approve', { id }),
    reject: (id) => act('reject', { id }),
    lock: (id) => act('lock', { id }),
    unlock: (id) => act('unlock', { id }),
    disable(id) {
      ask({ title: `Disable ${line(id, 128)}?`, detail: 'This retires it for good; the same text is not admitted again.', ok: 'Disable' }, 'disable', { id });
    },
    toggleHistory(isShown) {
      history = { ...history, open: Boolean(isShown) };
      changed();
      if (history.open && (!history.rows || history.error)) loadJournal();
    },
    setRollbackTo(value) {
      history = { ...history, to: Number(value) };
      changed();
    },
    rollback() {
      const to = Number(snap.content?.history.to);
      if (!snap.content || snap.content.history.rollbackDisabled || !Number.isSafeInteger(to)) return;
      ask({
        title: `Roll back to revision ${to}?`,
        detail: `The skills of ${project?.name ?? 'this project'} are set back to how they were at revision ${to}. The rollback is itself a new revision, so it can be rolled back too. Recorded runs are kept.`,
        ok: 'Roll back',
      }, 'rollback', { to });
    },
    retryHistory: loadJournal,
    retry() {
      actError = '';
      load();
    },
  };
}

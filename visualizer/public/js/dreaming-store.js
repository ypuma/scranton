// The Dreams drawer of a project without the DOM (.enma/dreaming-contract.md), opened from the project's actions in
// the sidebar. It reads GET /api/projects/:id/dreaming and posts preview, sweep, settings and rollback, and for model
// reflection propose, proposal/apply, proposal/reject and cancel. Opening it never changes the chat on screen. Every
// reply is checked against the project it was asked for: a reply that arrives after the drawer closed or moved to
// another project is dropped. Everything is plain text for the view; model text is never markup. The island in
// visualizer/src/dreams/ renders the snapshot, including a view of every list.
import { CLIENT_HEADERS } from './control.js';
import { postJson } from './control-panel.js';
import { getJson } from './accounts-store.js';
import { parseModels, modelGroups, parseModelKey } from './accounts.js';
import { formatWhen } from './format.js';
import {
  BUSY_POLL_MS, REFLECT_POLL_MS, PHASE_LABEL, PHASE_NOTE, SIGNALS, COUNT_LABEL, ENGINE_LABEL, SINGLE_NOTE, DEMO_NOTE, OP_LABEL, NOTE_LABEL, EVIDENCE_LABEL,
  dreamingUrl, parseDreaming, score, shortHash, isIncumbent, isRecommended, cohortLabel, countsText, stateBadge, stateText, scheduleText, intervalText,
  replaySummary, recommendationText, buildSettings, rollbackConfirm, dreamingError,
  modelRef, refKey, refText, modelAvailable, reflectBadge, reflectNote, usageText, proposeBlock, disclosure, proposeConfirm, applyConfirm, rejectConfirm,
  ATTEMPTED_NOTE,
} from './dreaming.js';

const UNREADABLE = 'The server sent a Dreams answer this page cannot read.';
const BUSY_TEXT = {
  preview: 'Computing a preview...', sweep: 'Sweeping...', settings: 'Saving settings...', rollback: 'Rolling back...',
  propose: 'Starting generation...', apply: 'Applying the proposal...', reject: 'Rejecting the proposal...', cancel: 'Cancelling...',
};
export const NOTHING_TO_ROLL_BACK = 'Nothing to roll back: no sweep, settings change or applied proposal was saved since the last rollback.';
export const ROLLBACK_TITLE = 'Restore the state before the last saved sweep, settings change or applied proposal, accepted notes included';
const REFLECT_KINDS = ['propose', 'apply', 'reject', 'cancel'];
const KIND_PATH = { apply: 'proposal/apply', reject: 'proposal/reject' };
// what waits while a reflection job runs; Preview reads only and Cancel is the way out
const WAITS_FOR_JOB = ['sweep', 'settings', 'rollback', 'propose', 'apply', 'reject'];
const SAVE_WAIT = 'Saving waits until the project is idle and no proposal is being generated.';
const INCOMPLETE = 'This proposal could not be shown in full here (too long or in a form this page does not know), so it cannot be applied from this drawer. Reject it, or review it with scranton dreaming status --json.';
const QUIET = Object.freeze({ text: '', tone: '' });
const plural = (k, one, many) => `${k} ${k === 1 ? one : many}`;

// -> { ok, status, data }; status 0 = no answer
async function getDoc(url, signal) {
  try {
    const r = await fetch(url, { cache: 'no-store', headers: CLIENT_HEADERS, signal });
    let data = null;
    try { data = await r.json(); } catch { /* empty or non-JSON body */ }
    return { ok: r.ok, status: r.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  }
}

// ------------------------------------------------------------ the lists, as plain text
const sourcesView = (sources) => sources.map((s) => ({ text: `${s.path} · ${shortHash(s.sha256)}`, title: s.sha256 ? `${s.path}\nsha256 ${s.sha256}` : s.path }));
const quotesView = (evidence) => evidence.map((q) => ({
  role: q.role, label: EVIDENCE_LABEL[q.role], quote: q.quote,
  meta: [q.path && `${q.path} · ${shortHash(q.sha256)}`, q.at && formatWhen(q.at)].filter(Boolean).join(' · '),
  title: q.sha256 ? `${q.path}\nsha256 ${q.sha256}` : '',
}));
const noteParts = (n) => ({ head: [n.type && NOTE_LABEL[n.type], n.title].filter(Boolean).join(': '), text: n.text ?? '' });

function opView(op) {
  const type = op.after?.type || op.type || op.before[0]?.type || '';
  return {
    action: op.action,
    // the change, its type and the note it is about
    head: [OP_LABEL[op.action], type && NOTE_LABEL[type], op.after?.title || op.title || op.before.map((b) => b.title).filter(Boolean).join(' + ') || 'Untitled note'].filter(Boolean),
    before: { label: op.before.length > 1 ? `Before (${op.before.length} notes merged)` : 'Before', notes: op.before.map(noteParts), empty: 'No note yet.' },
    after: { label: 'After', notes: op.after ? [noteParts(op.after)] : [], empty: 'Removed. No note takes its place.' },
    why: op.reason ? `Model's reason: ${op.reason}` : 'The model gave no reason.',
    quotes: quotesView(op.evidence),
    noQuote: op.evidence.length ? '' : op.action === 'remove' ? 'No quote. Removing a generated note needs none.' : 'No quote reported.',
  };
}

function lists(d, saved, preview) {
  const r = d.replay;
  const memoryEmpty = preview ? 'This preview would promote nothing.' : d.lastSweepAt ? 'Nothing passed every gate yet, so no memory was promoted.' : 'No memory yet. A sweep promotes recurring verified outcomes.';
  const recs = r.recommendations.map((x) => ({ text: recommendationText(x, (saved ?? d).applyPolicy), title: x.cohort ? `Evaluator recipe sha256 ${x.cohort}` : '', rationale: x.rationale ?? '' }));
  return {
    phases: d.phases.map((p) => ({ phase: p.name, name: PHASE_LABEL[p.name], count: String(p.count), status: p.known ? p.status || 'no status' : 'not reported', note: PHASE_NOTE[p.name] })),
    memory: d.memory.map((m) => ({
      text: m.text, score: `score ${score(m.score)}`,
      meta: m.promotedAt ? `Promoted ${formatWhen(m.promotedAt)} · ${plural(m.sources.length, 'source', 'sources')}` : plural(m.sources.length, 'source', 'sources'),
      sources: sourcesView(m.sources),
    })),
    memoryEmpty: d.memory.length ? '' : memoryEmpty,
    candidates: d.candidates.map((c) => ({
      text: c.text, eligible: c.eligible, gate: c.eligible ? 'Passes gates' : 'Held back', score: `score ${score(c.score)}`,
      signals: [
        ...SIGNALS.filter(([key]) => key in c.signals).map(([key, label, weight]) => [label, `${c.signals[key].toFixed(2)} × ${weight.toFixed(2)}`]),
        ...Object.entries(c.signals).filter(([key]) => !SIGNALS.some(([k]) => k === key))
          .map(([key, value]) => [COUNT_LABEL[key] ?? key, Number.isInteger(value) ? String(value) : value.toFixed(2)]),
      ],
      reasons: c.reasons, sourcesLabel: plural(c.sources.length, 'source', 'sources'), sources: sourcesView(c.sources),
    })),
    candidatesEmpty: d.candidates.length ? '' : 'No candidates. They come from outcomes that recur across recorded runs.',
    replay: {
      summary: replaySummary(r), objective: r.objective ? `Objective: ${r.objective}. Ties keep the configured limit.` : '',
      evals: r.evaluations.map((v) => ({
        engine: ENGINE_LABEL[v.engine], cohort: cohortLabel(v.cohort).replace('cohort ', ''),
        cohortTitle: v.cohort ? `Evaluator recipe sha256 ${v.cohort}` : 'The server reported no cohort for this comparison', cohortId: v.cohort,
        cap: String(v.cap), incumbent: isIncumbent(v, r.recommendations), recommended: isRecommended(v, r.recommendations),
        score: score(v.score), quality: score(v.quality), attempts: String(v.attempts), rounds: String(v.rounds),
        result: v.eligible ? 'Eligible' : v.reasons.join('; ') || 'Not eligible',
      })),
      recs, noRecs: !recs.length && r.evaluations.length
        ? 'No recommendation: no lower limit scored strictly better on the same recorded attempts without losing quality, so the configured limit stays.' : '',
      limits: r.limitations,
    },
    // newest first
    diary: [...d.diary].reverse().map((x) => ({ at: x.at ? formatWhen(x.at) : '--:--:--', text: x.text, promoted: `${x.promoted} promoted` })),
    diaryEmpty: d.diary.length ? '' : 'No diary entries yet.',
    limits: d.limitations.length ? d.limitations : ['None reported.'],
  };
}

// confirm: the shared confirm dialog; getProjects(): the sidebar's projects document, for the project's name and the
// server's mode; announce: the page's announcer
export function createDreamingStore({ confirm, getProjects = () => null, announce = () => {}, timers = globalThis }) {
  const listeners = new Set();
  let isOpen = false;
  // { id, name } of the project the drawer is about, null while closed
  let project = null;
  // the unsupported note (single-project server, demo) instead of any request
  let note = '';
  // the saved status, and a preview shown in its place until the human goes back or saves something
  let saved = null;
  let preview = null;
  let loading = false;
  let loadError = '';
  // the last refused preview, sweep or rollback; it stays until the next action, a reread does not clear it
  let actError = '';
  // the project left the list while the drawer was open
  let gone = false;
  // the mutation on its way: one of BUSY_TEXT's keys
  let busy = null;
  // bumped when the drawer closes or moves to another project: a reply for an older one is dropped
  let gen = 0;
  let abort = null;
  let pollTimer = 0;
  let form = null;
  let formSnap = '';
  let formError = '';
  let invalid = null;
  let notes = { status: '', action: QUIET, settings: QUIET, reflect: QUIET, reflectError: '' };
  // GET /api/models: undefined while it loads, null when there is none (control API off, no answer)
  let catalog;
  let focus = { to: null, seq: 0 };
  let snap = null;

  const shown = () => preview ?? saved;
  // no snapshot yet: the form still shows nothing of this project, so nothing typed can be lost
  const norm = (f) => JSON.stringify(f && { ...f, interval: f.interval.trim(), tokens: f.tokens.trim(), timeout: f.timeout.trim() });
  const dirty = () => Boolean(saved) && formSnap !== '' && norm(form) !== formSnap;
  const generating = () => saved?.reflection?.state === 'running';
  // busy for a reason other than our project's reflection job, which the server also reports as busy. Only Preview
  // reads through a job; if a chat runs as well the server refuses it with 409.
  const serverBusy = () => saved?.state === 'busy' && !generating();
  const pending = () => saved?.reflection?.proposal ?? null;
  const locked = () => Boolean(busy) || gone || !saved;
  const choice = () => parseModelKey(form?.model ?? '');
  const want = (to) => { focus = { to, seq: focus.seq + 1 }; };
  const target = (to) => (isOpen ? { hidden: false, focus: () => { want(to); changed(); } } : null);

  // the options of the reflection model select; a saved model the list does not have is still offered
  function modelOptions(value) {
    const groups = modelGroups(catalog ?? null);
    const options = [{ value: '', label: 'No model chosen' }, ...groups.map((g) => ({
      type: 'section', title: g.label, disabled: g.disabled,
      options: g.options.map((o) => ({ value: o.value, label: o.text, description: o.title, disabled: g.disabled })),
    }))];
    const ref = parseModelKey(value);
    if (ref && !groups.some((g) => g.options.some((o) => o.value === value))) {
      options.push({ value, label: `${refText(ref)} (${catalog === undefined ? 'loading the model list' : 'not in the model list'})` });
    }
    return options;
  }

  function modelHint(c) {
    if (catalog === undefined) return 'Loading the model list...';
    if (!catalog) return 'The model list is not available here (it needs the control API), so no model can be chosen.';
    if (!catalog.providers.some((p) => p.signedIn && p.models.length)) return 'No provider is signed in. Sign in or add a key under Accounts first.';
    if (c && !modelAvailable(catalog, c)) return 'The chosen model is not signed in or not offered any more.';
    return 'Used by Generate proposal and by automatic proposals. There is no default model.';
  }

  // always the saved status: a preview is about local consolidation only
  function reflectionView() {
    const s = saved;
    const r = s?.reflection;
    if (!r) return null;
    const usage = r.usage ?? r.proposal?.usage ?? null;
    const showUsage = r.state !== 'idle' || Boolean(usage);
    const c = choice();
    const block = proposeBlock(s, { catalog, choice: c, generating: busy === 'propose' });
    const [stateTextValue, stateTone] = reflectBadge(r);
    const p = r.proposal;
    let proposal = null;
    if (p) {
      const k = p.operations.length;
      const wait = locked() || serverBusy() || generating();
      proposal = {
        id: p.id, summary: p.summary || 'The model gave no summary.',
        meta: [p.model && `Model ${p.model}`, p.createdAt && `created ${formatWhen(p.createdAt)}`, plural(k, 'change', 'changes')].filter(Boolean).join(' · '),
        note: !p.complete ? INCOMPLETE : !k ? 'The model proposed no changes. Reject the proposal to clear it; nothing is applied.'
          : 'A quote shows where a change came from, not that it is right. Check every change before you apply the proposal.',
        ops: p.operations.map(opView),
        applyDisabled: wait || !p.complete || !k, rejectDisabled: wait,
      };
    }
    return {
      disclosure: disclosure({ tokens: s.reflectionMaxOutputTokens, timeout: s.reflectionTimeoutSeconds }),
      state: { text: stateTextValue, tone: stateTone },
      when: r.state === 'running' ? (r.startedAt ? `Started ${formatWhen(r.startedAt)}` : 'Started') : r.finishedAt ? `Ended ${formatWhen(r.finishedAt)}` : '',
      note: reflectNote(r), usage: showUsage ? usageText(usage) : '',
      proposeDisabled: locked() || Boolean(block),
      proposeHint: block || `Uses ${refText(c)}, chosen under Settings. You confirm before anything is sent.${r.finishedAt ? ` ${ATTEMPTED_NOTE}` : ''}`,
      cancel: generating() ? { disabled: Boolean(busy) || gone } : null,
      error: notes.reflectError, status: notes.reflect,
      proposal,
      notes: r.memory.map((m) => ({
        head: [m.type && NOTE_LABEL[m.type], m.title || 'Untitled note'].filter(Boolean), text: m.text ?? '',
        meta: [m.createdAt && `Proposed ${formatWhen(m.createdAt)}`, m.evidence.length && plural(m.evidence.length, 'quote', 'quotes')].filter(Boolean).join(' · '),
        quotes: quotesView(m.evidence), sources: m.sources.length ? sourcesView(m.sources) : [],
      })),
      notesEmpty: r.memory.length ? '' : 'No accepted notes yet. A note appears here only after you apply a proposal.',
      limits: r.limitations,
      modelHint: modelHint(c),
    };
  }

  function compute() {
    const d = shown();
    const showContent = Boolean(d) && !note;
    const wait = locked() || serverBusy();
    const typed = Number((form?.interval ?? '').trim());
    const saveWait = serverBusy() || generating();
    const [stateTextValue, stateTone] = showContent ? stateBadge(d, { preview: Boolean(preview), sweeping: busy === 'sweep' }) : ['', ''];
    return {
      open: isOpen,
      project: project ? project.name : '',
      empty: note || (gone ? '' : !saved && loading ? 'Loading dreams...' : ''),
      error: note ? '' : gone ? 'This project is no longer in the project list. Nothing more can be done here.' : loadError || actError,
      retry: !note && !gone && Boolean(loadError) && !loading,
      status: notes.status,
      busy: Boolean(busy) || (loading && !saved),
      foot: dirty() ? 'Unsaved settings' : preview ? 'Preview shown, not saved' : generating() ? 'Generating a proposal' : pending() ? 'Proposal waiting for review' : '',
      content: showContent ? {
        state: { text: stateTextValue, tone: stateTone },
        last: d.lastSweepAt ? `Last saved sweep ${formatWhen(d.lastSweepAt)}` : 'No sweep saved yet',
        stateNote: stateText(saved ?? d), counts: countsText(d.counts),
        schedule: saved ? scheduleText(saved, (t) => formatWhen(t)) : '',
        preview: Boolean(preview),
        actions: {
          previewDisabled: wait, sweepDisabled: wait || generating(), rollbackDisabled: wait || generating(),
          rollbackNone: !saved?.canRollback, rollbackTitle: !saved?.canRollback ? NOTHING_TO_ROLL_BACK : ROLLBACK_TITLE, status: notes.action,
        },
        settings: form ? {
          fields: form, disabled: locked(),
          intervalHint: Number.isInteger(typed) && typed > 0 ? `About ${intervalText(typed)} between automatic sweeps. The default is 360.` : 'The default is 360 minutes.',
          saveDisabled: locked() || !dirty() || saveWait, reset: dirty(), error: formError, invalid,
          status: busy === 'settings' ? notes.settings : dirty() && saveWait && !gone ? { text: SAVE_WAIT, tone: '' } : notes.settings,
          modelOptions: modelOptions(form.model), reflection: Boolean(saved?.reflection),
        } : null,
        reflection: reflectionView(),
        ...lists(d, saved, preview),
      } : null,
      focus,
    };
  }

  function changed() {
    snap = compute();
    for (const fn of listeners) fn();
  }

  // ------------------------------------------------------------ server
  function stopPoll() {
    timers.clearTimeout(pollTimer);
    pollTimer = 0;
  }

  // a reflection job is followed until it ends, a project the server reports busy until it is idle again
  function schedulePoll() {
    stopPoll();
    if (!isOpen || !project || note || gone || busy) return;
    const wait = generating() ? REFLECT_POLL_MS : serverBusy() ? BUSY_POLL_MS : 0;
    if (wait) pollTimer = timers.setTimeout(() => load(), wait);
  }

  // the model list, for the reflection model select; a reply after the drawer moved on is dropped
  function loadModels() {
    const at = gen;
    catalog = undefined;
    return getJson('/api/models').then((doc) => {
      if (at !== gen || !isOpen) return;
      catalog = doc ? parseModels(doc) : null;
      changed();
    });
  }

  function load() {
    if (!project || note || gone) return Promise.resolve();
    abort?.abort();
    const ctl = new AbortController();
    abort = ctl;
    const at = gen;
    const id = project.id;
    loading = true;
    changed();
    return getDoc(dreamingUrl(id), ctl.signal).then((r) => {
      if (at !== gen || abort !== ctl) return;
      abort = null;
      loading = false;
      if (!r.ok) {
        loadError = dreamingError(r.status, r.data, 'The server did not answer. Is it still running?');
      } else {
        const d = parseDreaming(r.data, id);
        if (d) {
          const was = saved?.reflection?.state;
          saved = d;
          loadError = '';
          syncSettings();
          if (was === 'running' && d.reflection && d.reflection.state !== 'running') notes = { ...notes, status: endedText(d.reflection) };
        } else {
          loadError = UNREADABLE;
        }
      }
      changed();
      schedulePoll();
    });
  }

  // -> {} | { error }; kind is one of the POST suffixes
  async function act(kind, body = {}) {
    if (!project || locked()) return {};
    // the server refuses these while the project is busy (409); only Cancel may stop a job then
    if (kind !== 'cancel' && serverBusy()) return {};
    if (WAITS_FOR_JOB.includes(kind) && generating()) return {};
    const at = gen;
    const id = project.id;
    const reflect = REFLECT_KINDS.includes(kind);
    busy = kind;
    // a status read still on its way would land on top of this answer
    abort?.abort();
    abort = null;
    loading = false;
    stopPoll();
    actError = '';
    formError = '';
    const busyNote = { text: BUSY_TEXT[kind], tone: 'busy' };
    notes = { status: '', action: kind === 'settings' || reflect ? QUIET : busyNote, settings: kind === 'settings' ? busyNote : QUIET, reflect: reflect ? busyNote : QUIET, reflectError: '' };
    changed();
    const before = saved;
    const res = await postJson(dreamingUrl(id, KIND_PATH[kind] ?? kind), body);
    if (at !== gen) return {};
    busy = null;
    notes = { ...notes, action: QUIET, settings: QUIET, reflect: QUIET };
    if (!res.ok) {
      const error = dreamingError(res.status, res.data);
      if (kind === 'settings') formError = error;
      else if (reflect) notes = { ...notes, reflectError: error };
      else actError = error;
      changed();
      // a refused request may mean the state moved on (a sweep or a job started elsewhere): read it again
      if (res.status === 409) load();
      return { error };
    }
    const d = parseDreaming(res.data, id);
    if (!d) {
      // 202 for propose need not carry the status: the job shows in the next read
      if (kind === 'propose') {
        notes = { ...notes, status: doneText(kind, null, body) };
        want('status');
        load();
        return {};
      }
      if (reflect) notes = { ...notes, reflectError: UNREADABLE };
      else actError = UNREADABLE;
      changed();
      load();
      return { error: UNREADABLE };
    }
    if (kind === 'preview') {
      preview = { ...d, preview: true };
    } else if (reflect) {
      // reflection leaves a preview on screen and unsaved settings alone
      saved = { ...d, preview: false };
      syncSettings();
    } else {
      saved = { ...d, preview: false };
      preview = null;
      syncSettings({ force: true });
    }
    notes = { ...notes, status: doneText(kind, d, body, before) };
    want('status');
    changed();
    schedulePoll();
    return {};
  }

  function doneText(kind, d, body, before) {
    if (kind === 'preview') return `Preview ready: ${d.counts.promoted} would be promoted from ${plural(d.counts.episodes, 'recorded chain', 'recorded chains')}. Nothing was saved.`;
    if (kind === 'sweep') return sweepText(d, before);
    if (kind === 'rollback') return 'Rolled back to the state before the last saved change.';
    if (kind === 'propose') {
      const r = d?.reflection;
      if (r && r.state !== 'running') return endedText(r);
      return `Generating a proposal with ${refText(body)}. Cancel stops it; nothing is saved until you apply a proposal.`;
    }
    if (kind === 'apply') return 'Proposal applied. The accepted notes below are what new runs get as advisory history.';
    if (kind === 'reject') return 'Proposal rejected. No note changed.';
    if (kind === 'cancel') return d.reflection?.state === 'running' ? 'Cancel requested. The job ends shortly; nothing is saved.' : 'Generation cancelled. Nothing was saved.';
    const auto = d.reflectionSupported ? ` Automatic proposals are ${d.reflectionEnabled ? 'on' : 'off'}.` : '';
    return `Settings saved. Automatic sweeps are ${d.enabled ? 'on' : 'off'}; applying retry recommendations is ${d.applyPolicy ? 'on' : 'off'}.${auto} A run already going keeps its limits.`;
  }

  // The sweep reply carries no saved flag: with no recorded chain and no earlier sweep the server saves nothing and
  // reports no sweep time, and a sweep that found the same chains saves without a diary entry or a new rollback point.
  function sweepText(d, before) {
    if (!d.lastSweepAt) return 'Nothing to sweep: there is no recorded chain yet, so nothing was saved.';
    const what = `${d.counts.promoted} promoted from ${plural(d.counts.episodes, 'recorded chain', 'recorded chains')}`;
    const logged = d.diary.at(-1)?.id && d.diary.at(-1).id !== before?.diary.at(-1)?.id;
    return logged ? `Sweep saved: ${what}.` : `Sweep saved: ${what}. No recorded chain changed since the last sweep, so it made no new rollback point.`;
  }

  // a job this drawer followed has ended
  function endedText(r) {
    if (r.state === 'ready' && r.proposal) {
      const k = r.proposal.operations.length;
      return k ? `Proposal ready: ${plural(k, 'change', 'changes')} to review. Nothing is applied until you apply it.` : 'Proposal ready: the model proposed no changes.';
    }
    if (r.state === 'failed') return 'Generation failed. Nothing was saved.';
    if (r.state === 'cancelled') return 'Generation cancelled. Nothing was saved.';
    return 'Generation ended without a proposal.';
  }

  // ------------------------------------------------------------ settings form
  function syncSettings({ force = false } = {}) {
    if (!saved || (!force && dirty())) return;
    form = {
      enabled: saved.enabled, applyPolicy: saved.applyPolicy, interval: String(saved.intervalMinutes),
      reflectionEnabled: saved.reflectionEnabled, model: refKey(modelRef(saved.reflectionModel)) || '',
      tokens: String(saved.reflectionMaxOutputTokens), timeout: String(saved.reflectionTimeoutSeconds),
    };
    invalid = null;
    formError = '';
    formSnap = norm(form);
  }

  async function saveSettings() {
    if (locked() || !dirty() || serverBusy() || generating()) return;
    const built = buildSettings({ ...form, interval: form.interval.trim(), tokens: form.tokens.trim(), timeout: form.timeout.trim() }, saved, catalog ?? null);
    if (built.error) {
      formError = built.error;
      invalid = built.field ?? 'interval';
      want(`dreams-${invalid}`);
      return changed();
    }
    const r = await act('settings', built.body);
    if (r.error && isOpen) {
      want('dreams-settings-save');
      changed();
    }
  }

  // ------------------------------------------------------------ actions
  function rollback() {
    if (locked() || serverBusy() || generating()) return;
    if (!saved.canRollback) {
      notes = { ...notes, action: { text: NOTHING_TO_ROLL_BACK, tone: 'error' } };
      return changed();
    }
    const at = gen;
    confirm({
      ...rollbackConfirm(project.name),
      action: async () => {
        if (at !== gen) return {};
        const r = await act('rollback');
        if (r.error) return { error: r.error };
        return { focus: target('status') };
      },
    });
  }

  // The model is always named in the request: the one chosen in Settings, never a server default.
  function propose() {
    const c = choice();
    if (locked() || proposeBlock(saved, { catalog, choice: c })) return;
    const at = gen;
    confirm({
      ...proposeConfirm(project.name, c, { tokens: saved.reflectionMaxOutputTokens, timeout: saved.reflectionTimeoutSeconds }),
      action: async () => {
        if (at !== gen) return {};
        // a poll may have found a job or a proposal while the dialog was open
        const block = proposeBlock(saved, { catalog, choice: c });
        if (block) return { error: block };
        const r = await act('propose', { provider: c.provider, model: c.model });
        if (r.error) return { error: r.error };
        return { focus: target('status') };
      },
    });
  }

  // Apply and Reject name the proposal shown; a different one arriving meanwhile is refused here and by the server
  function decide(kind, ask) {
    const p = pending();
    if (!p || locked() || serverBusy() || generating()) return;
    if (kind === 'apply' && (!p.complete || !p.operations.length)) return;
    const at = gen;
    confirm({
      ...ask(project.name, p.operations.length),
      action: async () => {
        if (at !== gen) return {};
        if (pending()?.id !== p.id) return { error: 'The proposal changed meanwhile. Review it again before deciding.' };
        const r = await act(kind, { proposalId: p.id });
        if (r.error) return { error: r.error };
        return { focus: target('status') };
      },
    });
  }

  // ------------------------------------------------------------ drawer
  function reset() {
    gen += 1;
    abort?.abort();
    abort = null;
    stopPoll();
    saved = null;
    preview = null;
    loading = false;
    loadError = '';
    actError = '';
    gone = false;
    busy = null;
    note = '';
    form = null;
    formSnap = '';
    formError = '';
    invalid = null;
    notes = { status: '', action: QUIET, settings: QUIET, reflect: QUIET, reflectError: '' };
    catalog = undefined;
  }

  // projectId: a project of the sidebar's document. -> true when the drawer opened.
  function open(projectId) {
    const doc = getProjects();
    const p = doc?.projects.find((x) => x.id === projectId) ?? null;
    reset();
    isOpen = true;
    project = p ? { id: p.id, name: p.name } : null;
    if (!doc) note = DEMO_NOTE;
    else if (doc.mode !== 'registry') note = SINGLE_NOTE;
    else if (!p || !dreamingUrl(p.id)) note = 'That project is not in the project list any more.';
    want('close');
    changed();
    if (note) return true;
    loadModels();
    load().then(() => {
      // the first action once there is something to act on, unless the human already moved on
      if (isOpen && saved && focus.to === 'close' && !snap.content?.actions.previewDisabled) {
        want('dreams-run-preview');
        changed();
      }
    });
    return true;
  }

  // The sidebar's document changed: a project removed meanwhile stops the drawer, a rename shows.
  function projects(doc) {
    if (!isOpen || !project || note) return;
    const p = doc?.projects.find((x) => x.id === project.id);
    if (p && doc.mode === 'registry') {
      project.name = p.name;
      return changed();
    }
    if (gone) return;
    gen += 1;
    abort?.abort();
    abort = null;
    stopPoll();
    busy = null;
    gone = true;
    announce(`Project ${project.name} was removed`);
    changed();
  }

  function finish() {
    reset();
    isOpen = false;
    project = null;
    changed();
  }

  // the Close button, Escape or the scrim: unsaved settings ask first
  function requestClose() {
    if (!dirty()) return finish();
    confirm({
      title: 'Discard settings changes?',
      detail: 'The Dreams settings you changed are not saved.',
      ok: 'Discard',
      action: () => {
        finish();
        return {};
      },
    });
  }

  snap = compute();
  return {
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    open, projects, requestClose,
    render: changed,
    project: () => project?.id ?? null,
    showing: () => (preview ? 'preview' : saved ? 'saved' : null),
    setField(name, value) {
      if (!form) return;
      form = { ...form, [name]: value };
      if (invalid === name) invalid = null;
      formError = '';
      changed();
    },
    saveSettings,
    resetSettings() {
      syncSettings({ force: true });
      want('dreams-enabled');
      changed();
    },
    runPreview: () => act('preview'),
    sweep: () => act('sweep'),
    exitPreview() {
      preview = null;
      notes = { ...notes, status: 'Showing the saved state.' };
      want('dreams-run-preview');
      changed();
    },
    rollback, propose,
    cancel() {
      if (busy || gone || !generating()) return;
      act('cancel');
    },
    apply: () => decide('apply', applyConfirm),
    reject: () => decide('reject', rejectConfirm),
    retry() {
      loadError = '';
      actError = '';
      load();
    },
  };
}

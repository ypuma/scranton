// The side panel beside the main column, opened from the view bar: the Plan, the Browser (a preview of what the
// agents built, from a dev server on this computer) or the Changes of the run on screen. One at a time; the choice
// lasts across chats and reloads. A store; the island (visualizer/src/side/) draws it.
import { layoutStore } from './layout-store.js';
import { store } from './control-panel.js';
import { diffOf } from './diff.js';
import { planOf } from './plan.js';
import { createViewbarStore } from './viewbar-store.js';

export const SIDE_KEY = 'scranton.side';
export const PREVIEW_KEY = 'scranton.preview_url';
export const SIDE_VIEWS = ['plan', 'browser', 'changes'];
export const TITLES = { plan: 'Plan', browser: 'Browser', changes: 'Changes' };
const KIND_WORD = { write: 'wrote', wrote: 'wrote', edit: 'edited', edited: 'edited', create: 'created', delete: 'deleted' };
const LOCAL_ONLY = 'Only a dev server on this computer can be previewed: http://localhost:PORT or http://127.0.0.1:PORT.';
export const DIFF_PAGE = 240;

export function parseSide(v) {
  return SIDE_VIEWS.includes(v) ? v : null;
}

// The address of a dev server on this computer, or why it is none. The page's content security policy frames
// http://localhost and http://127.0.0.1 only, so anything else would stay blank.
export function parsePreviewUrl(raw, own = '') {
  const text = String(raw ?? '').trim();
  if (!text) return { error: 'Enter an address first.' };
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`);
  } catch {
    return { error: LOCAL_ONLY };
  }
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(url.hostname) || url.username || url.password) return { error: LOCAL_ONLY };
  // localhost and 127.0.0.1 can address the same listening socket.
  const current = URL.canParse(own) ? new URL(own) : null;
  if (current && current.protocol === 'http:' && current.port === url.port) return { error: 'That is this app. Enter the address of the app the agents built.' };
  return { url: url.href };
}

// The files the agents changed, each once, with who changed it last. agents: the run view's, newest file first.
export function changedFiles(agents) {
  const out = new Map();
  for (const a of agents ?? []) {
    for (const f of a.files ?? []) {
      if (!f?.path || f.kind === 'read') continue;
      const have = out.get(f.path);
      if (!have || String(f.ts ?? '') > String(have.ts ?? '')) out.set(f.path, { path: f.path, kind: KIND_WORD[f.kind] ?? String(f.kind ?? 'changed'), by: a.name ?? a.id, ts: f.ts ?? null });
    }
  }
  return [...out.values()].sort((a, b) => a.path.localeCompare(b.path));
}

function changesNote(rv, diff, files, patch, replay, engine) {
  if (!rv?.runId) return 'Select a run to see its changes.';
  if (diff?.loading) return 'Loading changes…';
  if (diff?.error) return 'Could not load the diff. ' + diff.error;
  if (diff?.masked) return (diff.truncated ? 'Partial diff. ' : '') + 'Some text matches a credential. Copies of this preview omit the original text.';
  if (patch) {
    if (diff.truncated) return 'Partial diff. Counts and copied patches cover the loaded portion only.';
    if (replay) return 'Saved patch for this run. It does not follow the replay position.';
    if (engine === 'pipeline' && rv.pendingGate === 'delivery') return 'Proposed patch. Review and decide in Details.';
    return '';
  }
  if (rv.integrated) {
    const { total, paths } = rv.integrated;
    if (!total) return 'No net changes were integrated into the project.';
    const extra = total > paths.length ? ' · ' + (total - paths.length) + ' more paths omitted' : '';
    return total + (total === 1 ? ' file integrated' : ' files integrated') + extra + '. No line diff is available.';
  }
  if (diff?.known || diff?.content === '') {
    return files.length ? 'No differences in the project yet. Agents also report writes that came out identical.' : 'No differences in this run.';
  }
  if (files.length) return 'Agents reported these files. No line diff is available.';
  return rv.live ? 'Waiting for the first change…' : 'No file changes recorded.';
}

function previewState(url = '') {
  return { url, shown: '', status: { text: '', tone: '' }, invalid: false, reload: 0 };
}

// onChange(open): the human opened or closed a panel, so what it shows may need to be fetched. viewbar: the view bar
// (viewbar-store.js), whose Plan, Browser and Changes buttons this fills and answers.
// onPlan(has): whether the run has a plan to read, for the Dashboard's "Read the plan"
export function createSidePanel({ onChange, onPlan, onRetry, viewbar = createViewbarStore() } = {}) {
  const listeners = new Set();
  const notify = () => { for (const fn of listeners) fn(); };
  let previewKey = PREVIEW_KEY;
  let planKey = null;
  let changesKey = '';
  // browser: the address field, the page in the frame, the line under the bar; reload: asks the frame to load again
  let snap = {
    open: parseSide(layoutStore.get(SIDE_KEY)), asides: { plan: '', browser: '', changes: '' },
    browser: previewState(store.get(previewKey) ?? ''),
    plan: { items: [] },
    changes: { files: [], undone: '', note: '', diff: null, none: true },
    focus: { to: null, seq: 0 },
  };
  const update = (patch) => {
    snap = { ...snap, ...patch };
    notify();
  };
  const browser = (patch) => update({ browser: { ...snap.browser, ...patch } });
  // the panel the human chose (kept across chats), and the panels the chat on screen has no use for (a task chat
  // has no plan and no project diff): a chosen panel that is hidden there is closed, not forgotten
  let chosen = snap.open;
  let hidden = new Set();
  const shownOf = (name) => (name && !hidden.has(name) ? name : null);

  function sync() {
    const dataset = globalThis.document?.body?.dataset;
    if (dataset) {
      if (snap.open) dataset.side = snap.open;
      else delete dataset.side;
    }
    for (const name of SIDE_VIEWS) viewbar.set(name, { pressed: name === snap.open, shown: !hidden.has(name) });
  }

  function set(next, { focus = false } = {}) {
    if (next && hidden.has(next)) return;
    chosen = next;
    layoutStore.set(SIDE_KEY, next ?? '');
    update({ open: next, ...(focus && next ? { focus: { to: next === 'browser' && !snap.browser.shown ? 'browser-url' : 'side-title', seq: snap.focus.seq + 1 } } : {}) });
    sync();
    if (!next && snap.browser.shown) stop({ focus: false });
    onChange?.(next);
  }

  function show(raw) {
    const { url, error } = parsePreviewUrl(raw, globalThis.location?.origin ?? '');
    if (error) {
      browser({ status: { text: error, tone: 'error' }, invalid: true });
      return;
    }
    // Keep an address local to its project and origin. Persist no query or fragment.
    const local = new URL(url);
    store.set(previewKey, local.origin + local.pathname);
    update({
      asides: { ...snap.asides, browser: new URL(url).host },
      browser: { ...snap.browser, url, shown: url, invalid: false, reload: snap.browser.reload + Number(Boolean(snap.browser.shown)),
        status: { text: 'Preview requested from ' + local.host + '.', tone: '' } },
    });
  }

  for (const name of SIDE_VIEWS) viewbar.on(name, () => set(snap.open === name ? null : name, { focus: true }));
  sync();
  function stop({ focus = true } = {}) {
    update({ asides: { ...snap.asides, browser: '' }, browser: previewState(snap.browser.url),
      ...(focus ? { focus: { to: 'browser-url', seq: snap.focus.seq + 1 } } : {}) });
  }

  // rv: the run view on screen. diff: a pipeline chat's diff artifact ({ content, loading, error, truncated }) or null.
  // undone: what an undo of the run changed since (undo.js changesNote), '' for none.
  function render(rv, diff = null, undone = '', { replay = false, engine = 'team' } = {}) {
    const items = planOf(rv?.board);
    const word = rv?.board?.kind === 'step' ? 'step' : 'milestone';
    const source = rv?.plan;
    const plan = {
      items, word, runId: rv?.runId, live: rv?.live, direct: rv?.directAnswer, approval: rv?.approval,
      notice: rv?.board?.notice?.text, note: rv?.board?.note,
      overview: source && { summary: source.summary, criteria: source.criteria, risks: source.risks, assumptions: source.assumptions },
    };
    const nextPlan = JSON.stringify(plan);
    if (nextPlan !== planKey) {
      planKey = nextPlan;
      onPlan?.(items.length > 0);
      update({ plan, asides: { ...snap.asides, plan: items.length ? `${items.length} ${word}${items.length === 1 ? '' : 's'}` : '' } });
    }
    const files = changedFiles(rv?.agents);
    const sample = rv?.usage?.simulated;
    const key = JSON.stringify([rv?.runId, sample, rv?.live, rv?.pendingGate, files, rv?.integrated, diff?.key, diff?.loading, diff?.error, diff?.truncated, diff?.masked, diff?.known, undone, replay, engine]);
    if (key === changesKey && snap.changes.diff?.text === (diff?.content || undefined)) return;
    changesKey = key;
    const patch = diffOf(diff);
    const paths = new Set(patch?.stats.map(file => file.path));
    const integrated = (rv?.integrated?.paths ?? []).filter(path => !paths.has(path)).map(path => ({ path, kind: 'integrated' }));
    for (const file of integrated) paths.add(file.path);
    const reported = files.filter(f => !paths.has(f.path));
    const count = rv?.integrated?.total ?? (paths.size + reported.length);
    update({
      replay,
      changes: {
        runId: rv?.runId, files, integrated, reported, undone, note: [sample && 'Demo files. Shell output is simulated.', changesNote(rv, diff, files, patch, replay, engine)].filter(Boolean).join(' '),
        error: Boolean(diff?.error), truncated: Boolean(diff?.truncated), diff: patch,
        approval: engine === 'pipeline' && rv?.pendingGate === 'delivery',
      },
      asides: { ...snap.asides, changes: count ? count + (count === 1 ? ' file' : ' files') : '' },
    });
  }

  return {
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    render,
    get: () => snap.open,
    retry: () => onRetry?.(),
    project(id) {
      const key = id ? PREVIEW_KEY + '.' + id : PREVIEW_KEY;
      if (key === previewKey) return;
      previewKey = key;
      update({ browser: previewState(store.get(key) ?? ''), asides: { ...snap.asides, browser: '' } });
    },
    stop,
    set,
    // names: the panels the chat on screen does not offer
    hide(names) {
      const next = new Set(names ?? []);
      if ([...next].join() === [...hidden].join()) return;
      hidden = next;
      update({ open: shownOf(chosen) });
      sync();
      onChange?.(snap.open);
    },
    // the close button: the focus goes back to the view bar button that opened the panel
    close() {
      const from = snap.open ? viewbar.target(snap.open) : null;
      set(null);
      from?.focus();
    },
    // Only the existing Details view can make a decision about a pipeline run.
    details() {
      set(null);
      viewbar.press('dash');
      viewbar.target('dash')?.focus();
    },
    // the address bar
    input(url) {
      browser({ url, invalid: false, ...(snap.browser.status.tone === 'error' ? { status: { text: '', tone: '' } } : {}) });
    },
    submit: () => show(snap.browser.url),
    // a new assignment loads the address again, whatever the page inside went to since
    reload() {
      if (!snap.browser.shown) return;
      browser({ reload: snap.browser.reload + 1, status: { text: 'Preview requested again.', tone: '' } });
    },
  };
}

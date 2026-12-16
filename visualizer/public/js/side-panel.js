// The side panel beside the main column, opened from the view bar: the Plan, the Browser (a preview of what the
// agents built, from a dev server on this computer) or the Changes of the run on screen. One at a time; the choice
// lasts across chats and reloads. A store; the island (visualizer/src/side/) draws it.
import { store } from './control-panel.js';
import { classifyDiff } from './pipeline-model.js';
import { planOf } from './plan.js';
import { createViewbarStore } from './viewbar-store.js';

export const SIDE_KEY = 'scranton.side';
export const PREVIEW_KEY = 'scranton.preview_url';
export const SIDE_VIEWS = ['plan', 'browser', 'changes'];
export const TITLES = { plan: 'Plan', browser: 'Browser', changes: 'Changes' };
const KIND_WORD = { write: 'wrote', wrote: 'wrote', edit: 'edited', edited: 'edited', create: 'created', delete: 'deleted' };
const LOCAL_ONLY = 'Only a dev server on this computer can be previewed: http://localhost:PORT or http://127.0.0.1:PORT.';
export const DIFF_LINES_MAX = 4000;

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
  if (own && url.origin === own) return { error: 'That is this app. Enter the address of the app the agents built.' };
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

// What the Changes view says above its list. rv: the run view; diff: { content, loading, error, truncated, known }.
function changesNote(rv, diff, files) {
  const has = Boolean(diff?.content);
  return !rv?.runId ? 'No run is on screen.'
    : diff?.loading ? 'Loading the diff...'
      : diff?.error ? `The diff could not be shown. ${diff.error}`
        : has ? `What the run changed in the project${diff.truncated ? ', cut at the size limit' : ''}.`
          : diff?.known && files.length ? 'The project is the same as when the run started: what the agents wrote so far is not integrated yet, or came out identical.'
            : diff?.known ? 'The project is the same as when the run started.'
              : files.length ? 'The files the agents changed in this run, each with who touched it last.' : '';
}

// onChange(open): the human opened or closed a panel, so what it shows may need to be fetched. viewbar: the view bar
// (viewbar-store.js), whose Plan, Browser and Changes buttons this fills and answers.
// onPlan(has): whether the run has a plan to read, for the Dashboard's "Read the plan"
export function createSidePanel({ onChange, onPlan, viewbar = createViewbarStore() } = {}) {
  const listeners = new Set();
  const notify = () => { for (const fn of listeners) fn(); };
  const saved = store.get(PREVIEW_KEY) ?? '';
  let planKey = null;
  let changesKey = '';
  // browser: the address field, the page in the frame, the line under the bar; reload: asks the frame to load again
  let snap = {
    open: parseSide(store.get(SIDE_KEY)), asides: { plan: '', browser: '', changes: '' },
    browser: { url: saved, shown: '', status: { text: '', tone: '' }, invalid: false, reload: 0 },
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
    if (snap.open) document.body.dataset.side = snap.open;
    else delete document.body.dataset.side;
    for (const name of SIDE_VIEWS) viewbar.set(name, { pressed: name === snap.open, shown: !hidden.has(name) });
  }

  function set(next, { focus = false } = {}) {
    if (next && hidden.has(next)) return;
    chosen = next;
    store.set(SIDE_KEY, next ?? '');
    update({ open: next, ...(focus && next ? { focus: { to: next === 'browser' && !snap.browser.shown ? 'browser-url' : 'side-title', seq: snap.focus.seq + 1 } } : {}) });
    sync();
    if (next === 'browser' && !snap.browser.shown && snap.browser.url) show(snap.browser.url, { quiet: true });
    onChange?.(next);
  }

  function show(raw, { quiet = false } = {}) {
    const { url, error } = parsePreviewUrl(raw, globalThis.location?.origin ?? '');
    if (error) {
      if (!quiet) browser({ status: { text: error, tone: 'error' }, invalid: true });
      return;
    }
    store.set(PREVIEW_KEY, url);
    update({
      asides: { ...snap.asides, browser: new URL(url).host },
      browser: { ...snap.browser, url, shown: url, invalid: false, status: { text: quiet ? '' : `Opened ${url}. A blank frame means nothing answers there yet.`, tone: '' } },
    });
  }

  for (const name of SIDE_VIEWS) viewbar.on(name, () => set(snap.open === name ? null : name, { focus: true }));
  sync();
  if (snap.open === 'browser' && snap.browser.url) show(snap.browser.url, { quiet: true });

  // rv: the run view on screen. diff: a pipeline chat's diff artifact ({ content, loading, error, truncated }) or null.
  // undone: what an undo of the run changed since (undo.js changesNote), '' for none.
  function render(rv, diff = null, undone = '') {
    const items = planOf(rv?.board);
    const nextPlan = JSON.stringify(items);
    if (nextPlan !== planKey) {
      planKey = nextPlan;
      onPlan?.(items.length > 0);
      const word = rv?.board?.kind === 'step' ? 'step' : 'milestone';
      update({ plan: { items }, asides: { ...snap.asides, plan: items.length ? `${items.length} ${word}${items.length === 1 ? '' : 's'}` : '' } });
    }
    const files = changedFiles(rv?.agents);
    const key = JSON.stringify([rv?.runId, files, diff?.key, diff?.loading, diff?.error, Boolean(diff?.content), diff?.known, undone]);
    if (key === changesKey) return;
    changesKey = key;
    const has = Boolean(diff?.content);
    const lines = has ? classifyDiff(diff.content) : [];
    update({
      changes: {
        files, undone, note: changesNote(rv, diff, files), none: !files.length && !has && !diff?.loading,
        diff: has ? { text: diff.content, count: lines.length, lines: lines.slice(0, DIFF_LINES_MAX), more: Math.max(0, lines.length - DIFF_LINES_MAX) } : null,
      },
      asides: { ...snap.asides, changes: files.length ? `${files.length} file${files.length === 1 ? '' : 's'}` : '' },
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
    // the address bar
    input(url) {
      browser({ url, invalid: false, ...(snap.browser.status.tone === 'error' ? { status: { text: '', tone: '' } } : {}) });
    },
    submit: () => show(snap.browser.url),
    // a new assignment loads the address again, whatever the page inside went to since
    reload() {
      if (!snap.browser.shown) return;
      browser({ reload: snap.browser.reload + 1, status: { text: `Reloaded ${snap.browser.shown}.`, tone: '' } });
    },
  };
}

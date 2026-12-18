// The sections of the Dashboard fold: a section the human closed stays closed across chats and reloads, so the
// first sight is what they chose to keep open. A store; the Dashboard island draws the sections (src/dash/), where
// the chevron button is the control and a press on the rest of the header is a shortcut for it.
import { layoutStore as store } from './layout-store.js';

export const FOLD_KEY = 'scranton.folds';

// The stored choices, as { name: boolean }; anything else is no choice.
export function parseFolds(raw) {
  try {
    const v = JSON.parse(raw ?? '');
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v).filter(([, open]) => typeof open === 'boolean'));
  } catch {
    return {};
  }
}

// The sections a Dashboard opens before the human chose otherwise.
export const FOLD_DEFAULTS = { agents: true, tools: false, lanes: false, board: true, usage: false };

// -> a store: snapshot() is { name: open }; toggle(name) flips one and remembers it
export function createFolds({ storage = store, defaults = FOLD_DEFAULTS } = {}) {
  const listeners = new Set();
  const saved = parseFolds(storage.get(FOLD_KEY));
  let snap = { ...defaults, ...saved };
  function set(names, open) {
    const patch = Object.fromEntries(names.map(name => [name, Boolean(open)]));
    if (names.every(name => snap[name] === patch[name])) return;
    snap = { ...snap, ...patch };
    Object.assign(saved, patch);
    storage.set(FOLD_KEY, JSON.stringify(saved));
    for (const fn of listeners) fn();
  }
  return {
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    toggle: name => set([name], !snap[name]),
    set,
  };
}

// What the Settings drawer keeps on this computer, without the DOM: appearance (applied to the root element as it
// changes), what the New run form starts with, the remembered workflow and what the phone relay needs to show.
import { layoutStore } from './layout-store.js';
import { store } from './control-panel.js';
import { WORKFLOW_KEY, parseStoredWorkflow } from './control.js';
import { PREFS_KEY, RUN_DEFAULTS_KEY, parsePrefs, applyPrefs, parseParallel, parseRunDefaults } from './prefs.js';
import { relayTarget, relayCommands, mayBeRelay, relayPaired } from './phone-relay.js';

export const PARALLEL_HINT = "1-32. Empty uses the project's configuration.";
export const PARALLEL_BAD = 'Enter a whole number from 1 to 32, or leave it empty.';

// before the first paint of anything that reads them
export function loadPrefs(root = document.documentElement) {
  const prefs = parsePrefs(layoutStore.get(PREFS_KEY));
  applyPrefs(root, prefs);
  return prefs;
}

export function createSettingsStore({ root = document.documentElement, loc = location, paired: askPaired = relayPaired } = {}) {
  const listeners = new Set();
  const target = relayTarget(loc);
  let prefs = loadPrefs(root);
  // the field as typed: a number it cannot save stays on screen with its hint
  let parallel = null;
  let paired = false;
  let asking = null;
  let snap = null;

  function changed() {
    const run = parseRunDefaults(store.get(RUN_DEFAULTS_KEY));
    const text = parallel ?? (run.maxParallel ? String(run.maxParallel) : '');
    const bad = text.trim() !== '' && parseParallel(text) === null;
    snap = {
      prefs,
      parallel: text,
      parallelBad: bad,
      parallelHint: bad ? PARALLEL_BAD : PARALLEL_HINT,
      sandbox: run.sandbox ?? '',
      workflowRemembered: parseStoredWorkflow(store.get(WORKFLOW_KEY)) !== null,
      relay: target ? { port: target.port, attached: target.attached, commands: relayCommands(target.port) } : null,
      paired,
    };
    for (const fn of listeners) fn();
  }

  function saveRun(change) {
    const next = { ...parseRunDefaults(store.get(RUN_DEFAULTS_KEY)), ...change };
    for (const k of Object.keys(next)) if (next[k] === null || next[k] === '') delete next[k];
    store.set(RUN_DEFAULTS_KEY, JSON.stringify(next));
  }

  changed();
  return {
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    prefs: () => prefs,
    // the drawer opens: what other tabs or the run form changed is read again, the field keeps nothing typed
    reload() {
      prefs = loadPrefs(root);
      parallel = null;
      changed();
    },
    savePrefs(change) {
      prefs = { ...parsePrefs(layoutStore.get(PREFS_KEY)), ...change };
      layoutStore.set(PREFS_KEY, JSON.stringify(prefs));
      applyPrefs(root, prefs);
      changed();
    },
    setParallel(text) {
      parallel = text;
      const n = parseParallel(text);
      if (text.trim() === '' || n !== null) saveRun({ maxParallel: n });
      changed();
    },
    setSandbox(value) {
      saveRun({ sandbox: value });
      changed();
    },
    forgetWorkflow() {
      store.set(WORKFLOW_KEY, '');
      changed();
    },
    // asked when Settings opens, until a paired relay session is proven
    checkPaired() {
      if (paired || asking || !mayBeRelay(loc)) return asking;
      asking = askPaired().then((yes) => {
        asking = null;
        if (!yes) return;
        paired = true;
        changed();
      });
      return asking;
    },
  };
}

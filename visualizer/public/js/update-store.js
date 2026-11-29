// The desktop app's updates for Settings and the "ready" line in the top bar. The desktop shell checks, downloads and
// installs (.enma/updater-contract.md); this store only keeps its status object, calls its commands and says what
// the controls show. A browser has no shell to update, so the store says how Scranton is updated instead.
// No DOM: the views subscribe and render the snapshot.
import {
  UPDATE_COMMANDS, BROWSER_TEXT, UNAVAILABLE_TEXT, parseStatus, parseBusy, stateLine, lastCheckText, readyText, updateActions,
  notesOf, refusal, missingCommand, updaterApi, busyReason,
} from './updates.js';
import { CLIENT_HEADERS } from './control.js';

const BUSY_URL = '/api/app/busy';

// -> { running, waitingForHuman } from the app server, or null when it cannot say
async function askBusy(fetcher) {
  try {
    const res = await fetcher(BUSY_URL, { headers: CLIENT_HEADERS, credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(5000) });
    return res?.ok ? parseBusy(await res.json()) : null;
  } catch {
    return null;
  }
}

const BROWSER = Object.freeze({ desktop: false, unavailable: true, browserText: BROWSER_TEXT, ready: null });

// busyEvery: how often the server is asked while an update waits to install; 0 asks only on the occasions below
export function createUpdateStore({ tauri = globalThis.__TAURI__, now = () => Date.now(), fetcher = (...a) => globalThis.fetch(...a), busyEvery = 15_000 } = {}) {
  const listeners = new Set();
  const api = updaterApi(tauri);
  if (!api) {
    return { desktop: false, snapshot: () => BROWSER, subscribe: () => () => {}, refresh() {}, check() {}, download() {}, install() {}, setAuto() {}, status: () => null };
  }

  let status = null;
  // the command on its way; the controls wait for its answer
  let pending = null;
  let unavailable = false;
  let action = { text: '', tone: '' };
  // The shell keeps the counts of its last refused install until the state changes, so they go stale once the
  // runs end. The server's own answer, the same one the shell asks before it installs, wins while it has one.
  let busy = null;
  let asking = null;
  let timer = null;
  // a server answer asked for before the latest refusal is older than it
  let ticket = 0;
  let snap = null;
  const shown = () => (status && busy ? { ...status, busy } : status);

  function compute() {
    const s = shown();
    const st = stateLine(s);
    const a = updateActions(s);
    const waiting = pending !== null;
    const reason = a.install.reason;
    const ready = readyText(s);
    return {
      desktop: true,
      unavailable,
      browserText: unavailable ? UNAVAILABLE_TEXT : '',
      version: s?.current ?? '',
      state: unavailable ? { text: '', tone: '' } : st,
      checked: s ? lastCheckText(s, now()) : '',
      check: { shown: a.check.shown, disabled: waiting || a.check.disabled },
      download: { shown: a.download.shown, disabled: waiting || a.download.disabled },
      install: { shown: a.install.shown, disabled: waiting || a.install.disabled },
      busy: a.install.shown && reason ? `Restart and update waits: ${reason}` : '',
      autoDisabled: !s || waiting,
      autoCheck: Boolean(s?.autoCheck),
      autoInstall: Boolean(s?.autoInstall),
      notes: notesOf(s),
      action,
      ready: ready ? { text: ready, busy: reason ? `(${reason})` : '', disabled: waiting || a.install.disabled } : null,
    };
  }

  function changed() {
    snap = compute();
    for (const fn of listeners) fn();
  }

  function askAgain() {
    if (asking || status?.state !== 'ready') return;
    const mine = ticket;
    asking = askBusy(fetcher).then((counts) => {
      asking = null;
      if (mine !== ticket) return;
      busy = counts;
      changed();
    });
  }
  function follow() {
    const ready = status?.state === 'ready';
    if (ready && !timer && busyEvery > 0) timer = setInterval(askAgain, busyEvery);
    if (!ready && timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function take(next) {
    const becameReady = next.state === 'ready' && status?.state !== 'ready';
    status = next;
    unavailable = false;
    follow();
    if (becameReady) {
      busy = null;
      ticket += 1;
      askAgain();
    }
  }

  function adopt(doc) {
    const next = parseStatus(doc);
    if (!next) return false;
    take(next);
    changed();
    return true;
  }

  // -> true when the shell answered with a status
  async function call(name, args, failText) {
    if (pending) return false;
    pending = name;
    action = { text: '', tone: '' };
    changed();
    let answer;
    let failed = null;
    try {
      answer = await api.call(name, args);
    } catch (err) {
      failed = refusal(err);
    }
    pending = null;
    if (!failed) {
      if (!adopt(answer)) changed();
      return true;
    }
    if (failed.status) take(failed.status);
    // a refused install is the shell's answer of just now
    const counts = failed.status?.busy ?? failed.busy;
    if (name === UPDATE_COMMANDS.install && counts) {
      busy = counts;
      ticket += 1;
    }
    if (!status && missingCommand(failed.message)) unavailable = true;
    const reason = busyReason(shown()?.busy);
    if (name === UPDATE_COMMANDS.install && reason) action = { text: `Not now: ${reason}. Restart and update when the runs are done.`, tone: 'error' };
    // an error state says it in the state line already
    else if (!unavailable && failed.status?.state !== 'error') action = { text: failed.message ? `${failText}: ${failed.message}` : failText, tone: 'error' };
    changed();
    return Boolean(failed.status);
  }

  const refresh = () => {
    askAgain();
    return call(UPDATE_COMMANDS.status, undefined, 'The update status could not be read');
  };

  if (api.listen) {
    // a shell that refuses the subscription still answers the commands
    Promise.resolve().then(() => api.listen((payload) => adopt(payload))).catch(() => {});
  }
  snap = compute();
  refresh();

  return {
    desktop: true,
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    refresh,
    check: () => call(UPDATE_COMMANDS.check, undefined, 'The check did not finish'),
    download: () => call(UPDATE_COMMANDS.download, undefined, 'The download did not start'),
    install: () => call(UPDATE_COMMANDS.install, undefined, 'The update could not be installed'),
    setAuto: (key, value) => call(UPDATE_COMMANDS.settings, { [key]: value }, 'The setting was not saved'),
    status: () => status,
  };
}

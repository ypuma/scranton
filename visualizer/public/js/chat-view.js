// The Chat view: a chat's runs as one conversation, from the engine-neutral entries of an adapter
// (.enma/chat-view-contract.md section 7, chat-entries.js), as a store; the island (visualizer/src/chat-view/)
// draws it and keeps the reader's place. It never reads an engine's events itself, and model text only ever
// becomes text.
import { groupRuns, runDigest, followers, announcement } from './chat-entries.js';

export const FOLLOW_SLACK_PX = 24;
export const LOAD_FAILED = 'The agent messages of this run could not be loaded.';

// Adapters rebuild plain entry, speaker and plan data from a new journal snapshot.
// Compare the whole displayed value, including the middle of long messages.
function same(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && same(a[k], b[k]));
}

function row(prev, x, cont, offer) {
  return prev && prev.cont === cont && prev.offer === offer && same(prev.x, x) ? prev : { x, cont, offer };
}

const unchanged = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// getEntries(): the whole conversation as Entry[], oldest first; the same array again means nothing changed.
// currentRunId(): the run shown in full; every other run is an earlier one and shows its request and reply.
// loadRun(runId) -> Promise<{ ok: true } | { error }>: fetch an earlier run's detail; getEntries() then has it.
//   null: earlier runs cannot be opened.
// announce(text, kind): the page's live region; called for a new reply and a question that waits, nothing else.
// ask(entry) -> { label, open() } | null: the one button of a question that waits, for an engine whose answer
//   controls are not docked under the transcript. The view itself never answers anything.
// plan: { brief, open() } | null: an entry that carries a plan shows it (as its titles, brief), with a button to
//   the whole plan.
export function createChatView({ getEntries, currentRunId = () => null, loadRun = null, announce = () => {}, ask = () => null, plan = null }) {
  const listeners = new Set();
  // entries shown in full, earlier runs showing their agent messages, and how their loading stands
  let expanded = new Set();
  const open = new Set();
  const loading = new Set();
  const failed = new Map();
  // replies and questions that were announced, or were history when the page got them
  const said = new Set();
  let drawn = null;
  let drawnFor = null;
  // bumped by reset(): an earlier run that arrives for the previous chat is dropped
  let gen = 0;
  // groups: the runs, each with what it shows; epoch: another chat; bottom, reveal, measure: what the list is asked
  // to do once (go to the newest entry, show itself again, take where the reader is as their choice)
  let snap = { groups: [], expanded, day: null, epoch: 0, bottom: 0, reveal: 0, measure: 0, canLoad: Boolean(loadRun), plan: plan ? { brief: Boolean(plan.brief), open: Boolean(plan.open) } : null };
  const notify = () => { for (const fn of listeners) fn(); };
  const bump = (what) => {
    snap = { ...snap, [what]: snap[what] + 1 };
    notify();
  };

  // quiet: what is new in this render is history (a chat that was just opened), so nothing is announced.
  function render({ quiet = false, reading = null, refresh = false } = {}) {
    const entries = getEntries();
    const current = currentRunId();
    const day = new Date(Date.now()).toDateString();
    if (!reading && !refresh && entries === drawn && current === drawnFor && snap.day === day) return;
    drawn = entries;
    drawnFor = current;
    const runs = groupRuns(entries);
    const prior = new Map(snap.groups.map(g => [g.runId, g]));
    const groups = runs.map((g) => {
      const earlier = g.runId !== current;
      const shown = earlier && !open.has(g.runId) ? runDigest(g.entries) : g.entries;
      const follows = followers(shown);
      const prev = prior.get(g.runId);
      let byId;
      const rows = shown.map((x, j) => {
        let last = prev?.entries[j];
        // The live journal is a sliding window. After an eviction, index alone
        // would invalidate every following message on every tool update.
        if (last && last.x.id !== x.id) byId ??= new Map(prev.entries.map(item => [item.x.id, item]));
        if (byId) last = byId.get(x.id);
        return row(last, x, follows.has(x.id), x.kind === 'question' && x.tone === 'warn' ? ask(x)?.label ?? null : null);
      });
      const tools = earlier && loadRun ? { open: open.has(g.runId), loading: loading.has(g.runId), note: failed.get(g.runId) ?? '' } : null;
      if (prev && prev.earlier === earlier && same(prev.tools, tools) && unchanged(prev.entries, rows)) return prev;
      return { runId: g.runId, earlier, entries: rows, tools };
    });
    for (const g of runs) {
      if (g.runId !== current) continue;
      for (const x of g.entries) {
        const text = announcement(x);
        if (!text || said.has(x.id)) continue;
        said.add(x.id);
        if (!quiet) announce(text, x.kind);
      }
    }
    const stable = unchanged(snap.groups, groups);
    if (!reading && stable && snap.expanded === expanded && snap.day === day) return;
    snap = { ...snap, groups: stable ? snap.groups : groups, day, expanded, reading, measure: snap.measure + Number(Boolean(reading)) };
    notify();
  }

  async function toggleRun(runId) {
    if (!loadRun || loading.has(runId)) return;
    failed.delete(runId);
    if (open.has(runId)) {
      open.delete(runId);
      render({ reading: runId });
      return;
    }
    const at = gen;
    loading.add(runId);
    render({ refresh: true });
    let r = null;
    try {
      r = await loadRun(runId);
    } catch {
      // said as a failed load below
    }
    if (at !== gen) return;
    loading.delete(runId);
    if (r?.ok) open.add(runId);
    else failed.set(runId, r?.error || LOAD_FAILED);
    render({ reading: runId });
  }

  return {
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    render,
    // a long entry in full or clamped again; reading it means the next entry must not scroll it away
    toggle(id) {
      expanded = new Set(expanded);
      if (expanded.has(id)) expanded.delete(id);
      else expanded.add(id);
      snap = { ...snap, expanded, reading: null, measure: snap.measure + 1 };
      notify();
    },
    toggleRun,
    // the button of a question that waits
    ask(id) {
      const entry = getEntries().find((x) => x.id === id);
      if (entry) ask(entry)?.open();
    },
    openPlan: () => plan?.open?.(),
    // Another chat is on screen: nothing of the previous conversation carries over.
    reset() {
      gen += 1;
      expanded = new Set();
      for (const set of [open, loading, said]) set.clear();
      failed.clear();
      drawn = null;
      drawnFor = null;
      snap = { ...snap, groups: [], expanded, epoch: snap.epoch + 1 };
      notify();
    },
    // On screen again: a follower gets the newest entry and a reader the place they left.
    reveal: () => bump('reveal'),
    toBottom: () => bump('bottom'),
  };
}

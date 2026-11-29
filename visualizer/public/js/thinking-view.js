// The Thinking view: every agent of the run on screen in a column of its own, side by side, each with what it
// reasoned, what it wrote and the tools it called, in the order they happened, and the block it is writing now
// at the end. It takes the place of the chat while it is open; the view bar opens and closes it. A strip under
// the title names the agents and brings a column into view, and one agent can have the whole width to be read.
// Long blocks fold, every block and every column can be copied. A store; the island (visualizer/src/thinking/)
// draws it about once a second while a run is going, and keeps what the reader opened or scrolled to. Model text
// only ever becomes text, and nothing here is a live region.
import { createViewbarStore } from './viewbar-store.js';

export const LABEL = { reasoning: 'Reasoning', answer: 'Answer' };
export const ALONE_ICON = 'M9.5 3.5h3v3M12.5 3.5l-4 4M6.5 12.5h-3v-3M3.5 12.5l4-4';
export const THINK_NOTES = {
  none: 'No run is on screen.',
  off: 'This run kept no thinking: it ran before thinking was saved, or with an engine that saves none.',
  liveOnly: 'Only the thought in progress is shown: this run saves no thinking.',
  empty: 'Nothing has been thought yet.',
};

// "3 agents · 2 thinking now"
export function thinkingSummary(columns) {
  const live = columns.filter((c) => c.open || c.live).length;
  return [columns.length ? `${columns.length} agent${columns.length === 1 ? '' : 's'}` : '', live ? `${live} working now` : ''].filter(Boolean).join(' · ');
}

// What the line under the title says; '' when the columns speak for themselves.
export function thinkingNote({ runId, columns, off, live }) {
  if (!runId) return THINK_NOTES.none;
  const any = columns.some((c) => c.items.some((x) => x.kind !== 'tool') || c.open);
  if (off && live) return THINK_NOTES.liveOnly;
  if (off && !any) return THINK_NOTES.off;
  return any || columns.some((c) => c.items.length) ? '' : THINK_NOTES.empty;
}

// onToggle(open): the view was opened or closed, so what it shows may need to be fetched. viewbar: the view bar
// (viewbar-store.js), whose Thinking button this fills and answers.
export function createThinkingView({ onToggle = null, viewbar = createViewbarStore() } = {}) {
  const listeners = new Set();
  // data: what render() was last given; alone: the agent that has the whole width (null: side by side), kept until
  // another chat is on screen; epoch: another chat; focus: where the focus goes once drawn
  let snap = { open: false, data: {}, alone: null, epoch: 0, focus: { to: null, chip: null, seq: 0 } };
  const notify = () => { for (const fn of listeners) fn(); };
  const update = (patch) => {
    snap = { ...snap, ...patch };
    notify();
  };
  const focusOn = (target) => ({ focus: { to: null, chip: null, ...target, seq: snap.focus.seq + 1 } });

  function set(next, { focus = false } = {}) {
    if (snap.open === next) return;
    if (next) document.body.dataset.think = 'open';
    else delete document.body.dataset.think;
    viewbar.set('think', { pressed: next });
    update({ open: next, ...(focus && next ? focusOn({ to: 'think-title' }) : {}) });
    onToggle?.(next);
    if (focus && !next) viewbar.want('bar-think');
  }

  // an agent that left, or a run of one, gives the width back
  const fit = (alone, cols = snap.data.columns ?? []) => (alone && cols.length >= 2 && cols.some((x) => x.id === alone) ? alone : null);

  viewbar.on('think', () => set(!snap.open, { focus: true }));
  // Chat and Dashboard are the other two views: picking one leaves this one
  viewbar.onPress((part) => { if (part === 'chat' || part === 'dash') set(false); });

  return {
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    // next: { runId, columns: thoughtColumns(...), off: the server keeps no thoughts for it, live: it is going }
    render(next = snap.data) {
      update({ data: next, alone: fit(snap.alone, next.columns) });
    },
    isOpen: () => snap.open,
    open: () => set(true, { focus: true }),
    close: () => set(false),
    // the close button
    leave: () => set(false, { focus: true }),
    // one agent over the whole width, or all side by side again
    only(id) {
      update({ alone: fit(snap.alone === id ? null : id) });
    },
    // a chip while one agent has the width: that agent is the one shown
    pick(id) {
      update({ alone: fit(id) });
    },
    // All agents: side by side again; the focus goes to the chip of the agent that had the width
    everyone() {
      const from = snap.alone;
      update({ alone: null, ...focusOn({ chip: from }) });
    },
    // another chat: nothing of the previous one stays in a column, and nobody has the width
    reset() {
      update({ data: {}, alone: null, epoch: snap.epoch + 1 });
    },
  };
}

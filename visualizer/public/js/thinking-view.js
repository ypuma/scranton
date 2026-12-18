// The view bar owns navigation. The Thinking island keeps the reader's layout,
// comparisons, folds and scroll positions for the displayed run.
import { createViewbarStore } from './viewbar-store.js';

export const THINK_NOTES = {
  none: 'Choose a run to see agent activity.',
  off: 'No agent messages or reasoning were saved for this run.',
  liveOnly: 'Reasoning is available only while the agent is working.',
  empty: 'No agent activity recorded yet.',
};

export const working = c => Boolean(c.open || (c.live && !['waiting', 'blocked', 'error', 'failed'].includes(c.status)));
export const hasActivity = c => c.items.length > 0 || working(c) || ['waiting', 'blocked', 'error', 'failed'].includes(c.status);

export function thinkingSummary(columns) {
  const live = columns.filter(working).length;
  return [columns.length ? `${columns.length} agent${columns.length === 1 ? '' : 's'}` : '', live ? `${live} working now` : ''].filter(Boolean).join(' · ');
}

export function thinkingNote({ runId, columns, off, live }) {
  if (!runId) return THINK_NOTES.none;
  if (off && live) return THINK_NOTES.liveOnly;
  if (columns.some(hasActivity)) return '';
  return off ? THINK_NOTES.off : THINK_NOTES.empty;
}

export function createThinkingView({ onToggle = null, viewbar = createViewbarStore() } = {}) {
  const listeners = new Set();
  let snap = { open: false, data: {}, epoch: 0, focus: 0 };
  const update = patch => {
    snap = { ...snap, ...patch };
    for (const fn of listeners) fn();
  };
  function set(next, focus = false) {
    if (snap.open === next) return;
    if (next) document.body.dataset.think = 'open';
    else delete document.body.dataset.think;
    viewbar.set('think', { pressed: next });
    update({ open: next, focus: snap.focus + (focus && next ? 1 : 0) });
    onToggle?.(next);
    if (focus && !next) viewbar.want('bar-think');
  }

  viewbar.on('think', () => set(!snap.open, true));
  viewbar.onPress(part => { if (part === 'chat' || part === 'dash') set(false); });
  return {
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    render(next = snap.data) { update({ data: next }); },
    isOpen: () => snap.open,
    open: () => set(true, true),
    close: () => set(false),
    leave: () => set(false, true),
    reset: () => update({ data: {}, epoch: snap.epoch + 1 }),
  };
}

// The tabs of the activity panel (WAI-ARIA tabs pattern) as a store: which tab is chosen, and which tab button the
// keys moved the focus to. The activity island (visualizer/src/activity-panel/) draws them; an inactive panel is
// hidden, not removed, so what it shows keeps going.
export const TAB_NAMES = ['events', 'chat'];

// onSelect(name): another tab was chosen (its panel is on screen again)
export function createTabs({ names = TAB_NAMES, initial = names[0], onSelect } = {}) {
  const listeners = new Set();
  let snap = { current: initial, focus: { to: null, seq: 0 } };
  const notify = () => { for (const fn of listeners) fn(); };
  function select(name, { focus = false } = {}) {
    if (!names.includes(name)) return;
    const changed = name !== snap.current;
    snap = { current: name, focus: focus ? { to: `tab-${name}`, seq: snap.focus.seq + 1 } : snap.focus };
    notify();
    if (changed) onSelect?.(name);
  }
  return {
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    select,
    // one tab stop: the arrow keys, Home and End move between the tabs and take the focus along
    key(key) {
      const i = names.indexOf(snap.current);
      const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: names.length - 1 }[key];
      if (to === undefined) return false;
      select(names[(to + names.length) % names.length], { focus: true });
      return true;
    },
    current: () => snap.current,
  };
}

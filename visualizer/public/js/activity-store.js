// What the board and the usage displays of the page draw, without the DOM: the run view of the run on screen
// (activity-model.js) as main.js's renderActivity() derives it about once a second, its board summary, and whether
// the board sheet is open. The board islands (dashboard, pipeline view, sheet) and the usage tables draw it.
export function createActivityStore() {
  const listeners = new Set();
  // task: a task chat is on screen, whose run has no plan or milestones
  let snap = { rv: null, summary: '', engine: 'team', sheet: false, plan: false, task: false };
  const notify = () => { for (const fn of listeners) fn(); };
  return {
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    // rv: the run view; summary: the board's one line; engine: whose view is on screen
    set(rv, summary, engine, task = false) {
      if (snap.rv === rv && snap.summary === summary && snap.engine === engine && snap.task === task) return;
      snap = { ...snap, rv, summary, engine, task };
      notify();
    },
    openSheet() {
      if (snap.sheet) return;
      snap = { ...snap, sheet: true };
      notify();
    },
    closeSheet() {
      if (!snap.sheet) return;
      snap = { ...snap, sheet: false };
      notify();
    },
    sheetOpen: () => snap.sheet,
    // whether the run has a plan to read (the side panel knows): the board offers it then
    setPlan(plan) {
      if (snap.plan === plan) return;
      snap = { ...snap, plan };
      notify();
    },
  };
}

// A shared switch so both dashboard islands can suspend hidden subscriptions.
export function createVisibility() {
  const listeners = new Set();
  let visible = false;
  return {
    snapshot: () => visible,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    set(next) {
      if (next === visible) return;
      visible = next;
      for (const fn of listeners) fn();
    },
  };
}

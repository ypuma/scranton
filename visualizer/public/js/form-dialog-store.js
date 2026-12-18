// A small form in a dialog, without the DOM: New project, Rename and Remove in the sidebar. The page opens it with
// what it shows, its fields and the action Submit runs; an error keeps it open, with the field it is about marked.
// The island in visualizer/src/nav/ renders it and moves focus where focus() says.
const CLOSED = Object.freeze({
  open: false, kind: '', title: '', detail: '', submitLabel: '', fields: {}, limits: {}, invalid: null, error: '', busy: false,
  waiting: false, note: { text: '', tone: '' }, browse: null, hint: '', label: '', focus: { to: null, seq: 0 },
});

export function createFormDialogStore({ onClosed = () => {} } = {}) {
  const listeners = new Set();
  let snap = CLOSED;
  let action = null;
  let seq = 0;

  function set(next) {
    snap = next;
    for (const fn of listeners) fn();
  }

  return {
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    // view: { kind, title, submitLabel, fields, ... } as the island shows it; run(fields) -> { error?, field? }
    open(view, run, focus = null) {
      action = run;
      set({ ...CLOSED, ...view, open: true, focus: { to: focus, seq: ++seq } });
    },
    // what the page changes while it is open: a note, the picker's state, a field it filled
    patch(change) {
      if (snap.open) set({ ...snap, ...change, fields: { ...snap.fields, ...change.fields } });
    },
    setField(name, value) {
      if (!snap.open || snap.busy) return;
      // limits: the longest text a field takes, as maxlength cut it
      const max = snap.limits?.[name];
      if (typeof value === 'string' && max) value = value.slice(0, max);
      set({ ...snap, fields: { ...snap.fields, [name]: value }, invalid: snap.invalid === name ? null : snap.invalid });
    },
    focus(to) {
      if (snap.open) set({ ...snap, focus: { to, seq: ++seq } });
    },
    async submit() {
      const mine = action;
      if (!mine || snap.busy || snap.waiting) return;
      set({ ...snap, busy: true, error: '' });
      let r;
      try { r = (await mine(snap.fields)) ?? {}; }
      catch { r = { error: 'Could not confirm the change. Check the project list before trying again.' }; }
      if (action !== mine) return;
      set({ ...snap, busy: false, error: r.error ?? '', invalid: r.field ?? null, focus: r.field ? { to: r.field, seq: ++seq } : snap.focus });
    },
    // returnTo: the element of the page that takes focus back
    close(returnTo) {
      if (!snap.open) return;
      action = null;
      set(CLOSED);
      onClosed(returnTo);
    },
    isOpen: () => snap.open,
  };
}

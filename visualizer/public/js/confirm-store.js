// The shared confirm dialog without the DOM: one question at a time, its action run on OK, an error that keeps the
// question open, and questions about the chat on screen (scoped) dropped when the chat changes. The island in
// visualizer/src/confirm/ renders it; onClosed(focus) puts focus where the action said, or back on the page.
const CLOSED = Object.freeze({ open: false, title: '', detail: '', ok: '', busy: false, error: '' });

export function createConfirmStore({ onClosed = () => {} } = {}) {
  const listeners = new Set();
  let snap = CLOSED;
  let action = null;
  let pin = null;

  function set(next) {
    snap = next;
    for (const fn of listeners) fn();
  }

  function close(focus = null) {
    if (!snap.open) return;
    action = null;
    pin = null;
    set(CLOSED);
    onClosed(focus);
  }

  return {
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    // scoped: the action is about the chat on screen (pin() it), so a chat switch closes the dialog
    ask({ title, detail, ok, action: run, scoped = null }) {
      action = run;
      pin = scoped;
      set({ open: true, title, detail, ok, busy: false, error: '' });
    },
    async accept() {
      const mine = action;
      if (!mine || snap.busy) return;
      set({ ...snap, busy: true, error: '' });
      let r;
      try { r = (await mine()) ?? {}; }
      catch { r = { error: 'Could not confirm the result. Check the current state before trying again.' }; }
      // the dialog closed (or asks something else) meanwhile
      if (action !== mine) return;
      if (r.error) return set({ ...snap, busy: false, error: r.error });
      close(r.focus ?? null);
    },
    cancel() { if (!snap.busy) close(); },
    // a question about the previous chat has nothing left to act on
    dropScoped() {
      if (pin) close();
    },
  };
}

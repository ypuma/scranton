// A store for a surface whose parts belong to different modules (the top bar, the chat header): each owner fills
// its part with set(part, fields) and answers its press with on(part, fn); the island draws the snapshot and calls
// press(part). Focus requests are { to: element id, seq }. An unchanged part keeps the snapshot.
export function createPartsStore(initial, ids = {}, hiddenOf = (state, part) => !state[part]?.shown) {
  const listeners = new Set();
  const handlers = new Map();
  let state = { ...initial, focus: { to: null, seq: 0 } };
  const notify = () => { for (const fn of listeners) fn(); };
  const store = {
    snapshot: () => state,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    set(part, value) {
      const next = { ...state[part], ...value };
      if (JSON.stringify(next) === JSON.stringify(state[part])) return;
      state = { ...state, [part]: next };
      notify();
    },
    on(part, fn) {
      handlers.set(part, fn);
    },
    press: (part, ...args) => handlers.get(part)?.(...args),
    want(to) {
      state = { ...state, focus: { to, seq: state.focus.seq + 1 } };
      notify();
    },
    // a focus target for the confirm dialog and the panels: hidden while its part is
    target(part) {
      return { get hidden() { return hiddenOf(state, part); }, focus: () => store.want(ids[part] ?? part), id: ids[part] ?? part };
    },
  };
  return store;
}

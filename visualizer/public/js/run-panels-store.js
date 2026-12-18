// The run control's panels without the DOM: the human-answer panel, the exit output of a run process that died,
// recovery of a chat an earlier run still holds (with the note a release leaves), and the empty state's words.
// control-panel.js decides what they say and answers their actions; the islands in visualizer/src/control/ draw
// the snapshot. Focus requests are { to, seq } with an element id; 'hitl-first' is the first decision button.
export function createRunPanelsStore() {
  const listeners = new Set();
  let state = {
    hitl: null,
    exit: null,
    recovery: null,
    releaseNote: '',
    empty: { enabled: false, kind: '', title: 'No run yet', detail: null },
    focus: { to: null, seq: 0 },
  };
  let actions = {}, consumed = 0;
  const store = {
    snapshot: () => state,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    // patch: some of the panels; an unchanged value keeps the snapshot, so the islands do not draw again
    set(patch) {
      const next = { ...state };
      let changed = false;
      for (const [k, v] of Object.entries(patch)) {
        if (JSON.stringify(state[k]) === JSON.stringify(v)) continue;
        next[k] = v;
        changed = true;
      }
      if (!changed) return;
      state = next;
      for (const fn of listeners) fn();
    },
    consumeFocus(seq) {
      if (seq <= consumed || seq !== state.focus.seq) return false;
      consumed = seq;
      return true;
    },
    want(to) {
      state = { ...state, focus: { to, seq: state.focus.seq + 1 } };
      for (const fn of listeners) fn();
    },
    // a focus target for the confirm dialog and fallbackFocus(): hidden while its panel is not drawn
    target(id, panel) {
      return { get hidden() { return !state[panel]; }, focus: () => store.want(id), id };
    },
    // control-panel.js hands its handlers over: decide(d), toggleFeedback(), setFeedback(text), sendFeedback(),
    // cancelFeedback(), answerAgain(), dismissExit(), checkRecovery(), stopOrphan(), release()
    setActions(next) {
      actions = next;
    },
    act: (name, ...args) => actions[name]?.(...args),
  };
  return store;
}

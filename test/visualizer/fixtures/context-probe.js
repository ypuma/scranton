// The Context drawer and the composer's context line as their tests read them: the elements by id, answered from
// context-store.js; anything else from the page's fake DOM. Lists are the store's
// own views; the island that draws them has its own tests (context-island.test.js).
function node(fields) {
  const base = {
    hidden: false, textContent: '', disabled: false, dataset: {}, childNodes: [], title: '', attrs: {},
    getAttribute(k) { return this.attrs[k] ?? null; },
    async fire() {},
    focus() {},
    isConnected: true,
  };
  return Object.defineProperties(base, Object.getOwnPropertyDescriptors(fields));
}
const live = (target, extra) => Object.defineProperties(target, Object.getOwnPropertyDescriptors(extra));

export function contextProbe(store, page$) {
  const s = () => store.snapshot();
  const c = () => s().content;
  const b = () => c()?.budget ?? null;
  const n = () => c()?.notes ?? null;
  const close = node({ id: 'close', fire: async () => store.requestClose() });
  const text = (get, hiddenWhenEmpty = false) => node({ get textContent() { return get() ?? ''; }, get hidden() { return hiddenWhenEmpty ? !get() : false; } });
  const tone = (get) => node({ get textContent() { return get()?.text ?? ''; }, get dataset() { return { tone: get()?.tone ?? '' }; } });
  const button = (disabled, act, extra = {}) => live(node({ get disabled() { return disabled() ?? true; }, fire: async () => act() }), extra);
  const blocks = (list) => (list ?? []).map((x) => ({ ...x, dataset: { section: x.id }, textContent: `${x.title}${x.kind}${x.size}${x.note}${x.text}` }));

  const line = () => s().line;
  const els = {
    // the line in the Follow up composer (visualizer/src/thread/followup.jsx): opens the drawer
    'context-line': () => node({
      get hidden() { return !line(); }, get title() { return line()?.title ?? ''; }, get dataset() { return { tone: line()?.tone ?? '' }; },
      async fire(type) { if (type === 'click' && line()) return store.open(); },
    }),
    'context-line-text': () => node({ get textContent() { return line()?.text ?? ''; } }),
    'context-dialog': () => node({
      get open() { return s().open; },
      querySelectorAll: () => [close],
      querySelector: () => close,
      close: () => store.requestClose(),
      // Escape: the drawer would close by itself; the inline confirmation and unsaved changes take it first. A
      // click on the backdrop is a Close.
      async fire(type, ev = {}) {
        if (type === 'click' && ev.target === this) return store.requestClose();
        if (type !== 'cancel') return;
        if (store.escape()) ev.preventDefault?.();
      },
    }),
    'context-chat': () => text(() => s().chat),
    'context-body': () => node({ getAttribute: (k) => (k === 'aria-busy' ? String(s().busy) : null) }),
    'context-error': () => text(() => s().error, true),
    'context-retry-row': () => node({ get hidden() { return !s().retry; } }),
    'context-retry': () => button(() => false, store.retry),
    'context-empty': () => text(() => s().empty, true),
    'context-content': () => node({ get hidden() { return !c(); } }),
    'context-foot': () => text(() => s().foot),
    'context-engine': () => text(() => c()?.engine),
    'context-truncated': () => node({ get hidden() { return !c()?.truncated; } }),
    'context-degraded': () => node({ get hidden() { return !c()?.degraded; } }),
    'context-reset-at': () => text(() => c()?.resetAt),
    'context-usage': () => text(() => c()?.usage),
    'context-meter': () => node({
      get hidden() { return !c()?.meter; },
      get childNodes() { const m = c()?.meter; return m ? Array.from({ length: m.cells }, (_, i) => ({ dataset: { fill: i < m.full ? 'full' : '' } })) : []; },
      getAttribute(k) {
        const m = c()?.meter;
        return ({ 'aria-valuemax': m && String(m.max), 'aria-valuenow': m && String(m.now), 'aria-valuetext': m?.text })[k] ?? null;
      },
    }),
    'context-window-note': () => text(() => c()?.windowNote, true),
    'context-capped': () => text(() => c()?.capped, true),
    'context-figures': () => node({ get childNodes() { return (c()?.figures ?? []).flatMap(([k, v]) => [{ textContent: k }, { textContent: v }]); } }),
    'context-flags': () => node({ get textContent() { return c()?.flags?.text ?? ''; }, get hidden() { return !c()?.flags; }, get dataset() { return { tone: c()?.flags?.tone ?? '' }; } }),
    'context-sections': () => node({ get childNodes() { return blocks(c()?.sections); } }),
    'context-sections-empty': () => text(() => c()?.sectionsEmpty, true),
    'context-developer-section': () => node({ get hidden() { return !c()?.developer; } }),
    'context-developer-usage': () => text(() => c()?.developer?.usage),
    'context-developer-empty': () => node({ get hidden() { return !c()?.developer?.empty; } }),
    'context-developer': () => node({ get childNodes() { return blocks(c()?.developer?.blocks); } }),
    'context-history-note': () => text(() => c()?.history),
    'context-reset': () => button(() => c()?.reset.disabled, store.toggleReset, { getAttribute: (k) => (k === 'aria-expanded' ? String(Boolean(c()?.reset.expanded)) : null) }),
    'context-restore': () => button(() => c()?.restore?.disabled, store.restore, { get hidden() { return !c()?.restore; } }),
    'context-action-status': () => tone(() => c()?.action),
    'context-reset-confirm': () => node({ get hidden() { return !c()?.confirm; } }),
    'context-reset-question': () => text(() => c()?.confirm?.question),
    'context-reset-cancel': () => button(() => c()?.confirm?.disabled, store.cancelReset),
    'context-reset-ok': () => button(() => c()?.confirm?.disabled, store.confirmReset),
    'context-project': () => node({ async fire(type) { if (type === 'submit') return store.saveNotes(); } }),
    'context-project-name': () => text(() => c()?.projectName),
    'context-project-error': () => text(() => c()?.projectError, true),
    'context-instructions': () => text(() => c()?.instructions, true),
    'context-instructions-nested': () => node({ get hidden() { return !c()?.instructionsPaths; } }),
    'context-instructions-paths': () => text(() => c()?.instructionsPaths),
    'context-cross-row': () => node({ get dataset() { return { disabled: String(Boolean(c()?.cross.disabled)) }; } }),
    'context-cross': () => node({
      get checked() { return Boolean(c()?.cross.checked); },
      set checked(v) { this.pending = v; },
      get disabled() { return c()?.cross.disabled ?? true; },
      // a click on the box hands its new state on, as its change event would
      async fire(type) {
        if (type !== 'change') return;
        const v = this.pending ?? !c()?.cross.checked;
        this.pending = undefined;
        return store.setCross(v);
      },
    }),
    'context-cross-hint': () => text(() => c()?.cross.hint),
    'context-cross-status': () => tone(() => c()?.cross.status),
    'context-notes': () => node({
      get value() { return n()?.value ?? ''; },
      set value(v) { store.setNotes(v); },
      get disabled() { return n()?.disabled ?? true; },
      getAttribute: (k) => (k === 'aria-invalid' && n()?.invalid ? 'true' : null),
      isConnected: true,
    }),
    'context-notes-count': () => text(() => n()?.count),
    'context-notes-error': () => text(() => n()?.error, true),
    'context-notes-status': () => tone(() => n()?.status),
    'context-notes-undo': () => button(() => false, store.undoNotes, { get hidden() { return !n()?.undo; } }),
    'context-notes-save': () => button(() => n()?.saveDisabled, store.saveNotes),
    // budget
    'context-budget': () => node({ async fire(type) { if (type === 'submit') return store.saveBudget(); } }),
    'context-budget-mode': () => node({
      get value() { return b()?.mode ?? ''; },
      set value(v) { store.setBudget('mode', v); },
      get disabled() { return b()?.disabled ?? true; },
    }),
    'context-budget-value': () => node({
      get value() { return String(b()?.value ?? ''); },
      set value(v) { store.setBudget('value', v); },
      get disabled() { return b()?.disabled ?? true; },
      getAttribute(k) {
        if (k === 'aria-invalid') return b()?.invalid ? 'true' : null;
        if (k === 'min') return b() ? String(b().min) : null;
        if (k === 'max') return b() ? String(b().max) : null;
        return null;
      },
    }),
    'context-budget-range': () => text(() => b()?.range),
    'context-budget-only-row': () => node({ get hidden() { return !b()?.onlyLabel; } }),
    'context-budget-only': () => node({
      get checked() { return Boolean(b()?.only); },
      set checked(v) { store.setBudget('only', v); },
      get disabled() { return b()?.disabled ?? true; },
    }),
    'context-budget-only-label': () => text(() => b()?.onlyLabel),
    'context-budget-preview': () => text(() => b()?.preview),
    'context-budget-error': () => text(() => b()?.error, true),
    'context-budget-status': () => tone(() => b()?.status),
    'context-budget-reset': () => button(() => b()?.resetDisabled, store.resetBudget, { get title() { return b()?.resetTitle ?? ''; } }),
    'context-budget-save': () => button(() => b()?.saveDisabled, store.saveBudget),
  };

  const cache = new Map();
  function $(id) {
    if (!els[id]) return page$(id);
    if (!cache.has(id)) {
      const made = els[id]();
      made.id = id;
      cache.set(id, made);
    }
    return cache.get(id);
  }
  // whether the store last asked for focus on this element (the island moves it there)
  const isFocused = (el) => {
    const to = s().focus.to;
    return to === el.id || (to === 'close' && el.id === 'close');
  };
  return { $, close, isFocused };
}

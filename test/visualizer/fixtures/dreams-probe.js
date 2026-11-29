// The Dreams drawer as its tests read it: the elements they knew by id, answered from dreaming-store.js. Lists are
// the store's own views of them (phases, memory, candidates, evals, recs, diary, ops, notes); the island that draws
// them has its own tests (dreams-island.test.js).
function node(fields) {
  const base = {
    hidden: false, textContent: '', disabled: false, dataset: {}, childNodes: [], title: '', attrs: {},
    getAttribute(k) { return this.attrs[k] ?? null; },
    async fire() {},
    focus() {},
  };
  return Object.defineProperties(base, Object.getOwnPropertyDescriptors(fields));
}

export function dreamsProbe(store) {
  const s = () => store.snapshot();
  const c = () => s().content;
  const r = () => c()?.reflection ?? null;
  const set = () => c()?.settings ?? null;
  const p = () => r()?.proposal ?? null;
  const close = node({ id: 'close', fire: async () => store.requestClose() });
  const text = (get, hiddenWhenEmpty = false) => node({ get textContent() { return get() ?? ''; }, get hidden() { return hiddenWhenEmpty ? !get() : false; } });
  const tone = (get) => node({ get textContent() { return get()?.text ?? ''; }, get dataset() { return { tone: get()?.tone ?? '' }; } });
  const box = (name) => node({
    get checked() { return Boolean(set()?.fields[name]); },
    set checked(v) { store.setField(name, v); },
    get disabled() { return set()?.disabled ?? true; },
  });
  const input = (name) => node({
    get value() { return set()?.fields[name] ?? ''; },
    set value(v) { store.setField(name, v); },
    get disabled() { return set()?.disabled ?? true; },
    getAttribute(k) { return k === 'aria-invalid' && set()?.invalid === name ? 'true' : null; },
    get childNodes() {
      // as a select listed them: the empty choice, one group per provider, then a saved model the list lacks
      return name === 'model' ? (set()?.modelOptions ?? []).map((o) => (o.type === 'section'
        ? { label: o.title, disabled: Boolean(o.disabled), textContent: o.title, options: o.options }
        : { value: o.value, textContent: o.label })) : [];
    },
  });
  // extra keeps its getters live, as node() does
  const button = (disabled, act, extra = {}) => Object.defineProperties(node({ get disabled() { return disabled() ?? true; }, fire: async () => act() }), Object.getOwnPropertyDescriptors(extra));

  const els = {
    'dreams-dialog': () => node({
      get open() { return s().open; },
      querySelectorAll: () => [close],
      close: () => store.requestClose(),
      async fire(type, ev = {}) {
        if (type !== 'cancel') return;
        if (s().foot === 'Unsaved settings') ev.preventDefault?.();
        store.requestClose();
      },
    }),
    'dreams-project': () => text(() => s().project),
    'dreams-error': () => text(() => s().error, true),
    'dreams-retry-row': () => node({ get hidden() { return !s().retry; } }),
    'dreams-retry': () => button(() => false, store.retry),
    'dreams-status': () => text(() => s().status),
    'dreams-empty': () => text(() => s().empty, true),
    'dreams-content': () => node({ get hidden() { return !c(); } }),
    'dreams-body': () => node({ getAttribute: (k) => (k === 'aria-busy' ? String(s().busy) : null) }),
    'dreams-foot': () => text(() => s().foot),
    'dreams-state': () => tone(() => c()?.state),
    'dreams-last': () => text(() => c()?.last),
    'dreams-state-note': () => text(() => c()?.stateNote, true),
    'dreams-counts': () => text(() => c()?.counts),
    'dreams-schedule': () => text(() => c()?.schedule),
    'dreams-preview': () => node({ get hidden() { return !c()?.preview; } }),
    'dreams-preview-exit': () => button(() => false, store.exitPreview),
    'dreams-run-preview': () => button(() => c()?.actions.previewDisabled, store.runPreview),
    'dreams-sweep': () => button(() => c()?.actions.sweepDisabled, store.sweep),
    'dreams-rollback': () => button(() => c()?.actions.rollbackDisabled, store.rollback, {
      get title() { return c()?.actions.rollbackTitle ?? ''; },
      getAttribute: (k) => (k === 'aria-disabled' ? String(Boolean(c()?.actions.rollbackNone)) : null),
    }),
    'dreams-action-status': () => tone(() => c()?.actions.status),
    // settings
    'dreams-settings': () => node({ async fire(type) { if (type === 'submit') return store.saveSettings(); } }),
    'dreams-enabled': () => box('enabled'),
    'dreams-apply': () => box('applyPolicy'),
    'dreams-reflect-auto': () => box('reflectionEnabled'),
    'dreams-interval': () => input('interval'),
    'dreams-tokens': () => input('tokens'),
    'dreams-timeout': () => input('timeout'),
    'dreams-model': () => input('model'),
    'dreams-interval-hint': () => text(() => set()?.intervalHint),
    'dreams-model-hint': () => text(() => r()?.modelHint),
    'dreams-settings-error': () => text(() => set()?.error, true),
    'dreams-settings-status': () => tone(() => set()?.status),
    'dreams-settings-reset': () => button(() => false, store.resetSettings, { get hidden() { return !set()?.reset; } }),
    'dreams-settings-save': () => button(() => set()?.saveDisabled, store.saveSettings),
    // reflection
    'dreams-reflect': () => node({ get hidden() { return !r(); } }),
    'dreams-reflect-settings': () => node({ get hidden() { return !set()?.reflection; } }),
    'dreams-disclosure': () => text(() => r()?.disclosure),
    'dreams-reflect-state': () => tone(() => r()?.state),
    'dreams-reflect-when': () => text(() => r()?.when),
    'dreams-reflect-note': () => text(() => r()?.note, true),
    'dreams-reflect-usage': () => text(() => r()?.usage, true),
    'dreams-reflect-error': () => text(() => r()?.error, true),
    'dreams-reflect-status': () => tone(() => r()?.status),
    'dreams-propose': () => button(() => r()?.proposeDisabled, store.propose),
    'dreams-propose-hint': () => text(() => r()?.proposeHint),
    'dreams-cancel': () => button(() => r()?.cancel?.disabled, store.cancel, { get hidden() { return !r()?.cancel; } }),
    'dreams-proposal': () => node({ get hidden() { return !p(); } }),
    'dreams-proposal-summary': () => text(() => p()?.summary),
    'dreams-proposal-meta': () => text(() => p()?.meta),
    'dreams-proposal-note': () => text(() => p()?.note, true),
    'dreams-apply-proposal': () => button(() => p()?.applyDisabled, store.apply),
    'dreams-reject': () => button(() => p()?.rejectDisabled, store.reject),
    'dreams-notes-empty': () => text(() => r()?.notesEmpty, true),
    // lists: the store's views
    'dreams-ops': () => node({ get childNodes() { return p()?.ops ?? []; } }),
    'dreams-notes': () => node({ get childNodes() { return r()?.notes ?? []; } }),
    'dreams-reflect-limits': () => node({ get childNodes() { return (r()?.limits ?? []).map((t) => ({ textContent: t })); }, get hidden() { return !r()?.limits.length; } }),
    'dreams-phases': () => node({ get childNodes() { return c()?.phases ?? []; } }),
    'dreams-memory': () => node({ get childNodes() { return c()?.memory ?? []; } }),
    'dreams-memory-empty': () => text(() => c()?.memoryEmpty, true),
    'dreams-candidates': () => node({ get childNodes() { return c()?.candidates ?? []; } }),
    'dreams-candidates-empty': () => text(() => c()?.candidatesEmpty, true),
    'dreams-replay-summary': () => text(() => c()?.replay.summary),
    'dreams-objective': () => text(() => c()?.replay.objective, true),
    'dreams-evals-wrap': () => node({ get hidden() { return !c()?.replay.evals.length; } }),
    'dreams-evals': () => node({ get childNodes() { return c()?.replay.evals ?? []; } }),
    'dreams-recs': () => node({
      get childNodes() { return [...(c()?.replay.recs ?? []).map((x) => ({ ...x, textContent: `${x.text}${x.rationale}` })), ...(c()?.replay.noRecs ? [{ textContent: c().replay.noRecs }] : [])]; },
      get hidden() { return !c()?.replay.recs.length && !c()?.replay.noRecs; },
    }),
    'dreams-replay-limits': () => node({ get childNodes() { return (c()?.replay.limits ?? []).map((t) => ({ textContent: t })); }, get hidden() { return !c()?.replay.limits.length; } }),
    'dreams-diary': () => node({ get childNodes() { return c()?.diary ?? []; } }),
    'dreams-diary-empty': () => text(() => c()?.diaryEmpty, true),
    'dreams-limits': () => node({ get childNodes() { return (c()?.limits ?? []).map((t) => ({ textContent: t })); } }),
  };

  const cache = new Map();
  function $(id) {
    if (!cache.has(id)) {
      const made = els[id]?.();
      if (!made) throw new Error(`dreamsProbe: no element ${id}`);
      made.id = id;
      cache.set(id, made);
    }
    return cache.get(id);
  }
  // whether the store last asked for focus on this element (the island moves it there)
  const isFocused = (el) => {
    const to = s().focus.to;
    return to === el.id || (to === 'status' && el.id === 'dreams-status') || (to === 'close' && el.id === 'close');
  };
  return { $, close, isFocused };
}

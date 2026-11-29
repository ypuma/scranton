// The run control's panels (answer, exit, recovery with the release note, the empty state's words) as their tests
// read them: the old element ids answered from run-panels-store.js, anything else from the page's fake DOM. Focus
// follows the store's requests as the islands move it (visualizer/src/control/panels.jsx).
function node(fields) {
  const base = {
    hidden: false, textContent: '', disabled: false, dataset: {}, childNodes: [], title: '', attrs: new Map(),
    getAttribute(k) { return this.attrs.get(k) ?? null; },
    setAttribute(k, v) { this.attrs.set(k, String(v)); },
    removeAttribute(k) { this.attrs.delete(k); },
    async fire() {},
    focus() { globalThis.document.activeElement = this; },
    isConnected: true,
  };
  return Object.defineProperties(base, Object.getOwnPropertyDescriptors(fields));
}

export function panelsProbe(store, page$) {
  const s = () => store.snapshot();
  const h = () => s().hitl;
  const x = () => s().exit;
  const r = () => s().recovery;
  const cache = new Map();
  const panel = (get) => node({ get hidden() { return !get(); }, contains: (n) => Boolean(get()) && [...cache.values()].includes(n) });
  const text = (get, hiddenWhenEmpty = false) => node({ get textContent() { return get() ?? ''; }, get hidden() { return hiddenWhenEmpty ? !get() : false; } });
  const button = (b, act) => node({
    get hidden() { return !b()?.shown; }, get disabled() { return Boolean(b()?.disabled); }, get textContent() { return b()?.label ?? ''; },
    async fire(type) { if (type === 'click' && b()?.shown && !b()?.disabled) return act(); },
    async click() { if (b()?.shown && !b()?.disabled) return act(); },
  });
  const decision = (o) => {
    const id = `hitl-decision-${o.decision}`;
    if (!cache.has(id)) {
      cache.set(id, node({
        dataset: { decision: o.decision },
        get textContent() { return h()?.options.find((y) => y.decision === o.decision)?.label ?? ''; },
        get disabled() { return Boolean(h()?.disabled); },
        get className() { return o.primary ? 'btn btn-primary' : 'btn'; },
        getAttribute: (k) => (k === 'aria-expanded' && o.decision === 'feedback' ? String(Boolean(h()?.feedback.open)) : null),
        async fire(type) { if (type === 'click') return store.act('decide', o.decision); },
        async click() { return store.act('decide', o.decision); },
      }));
    }
    return cache.get(id);
  };
  const again = node({ textContent: 'Answer again', async fire(type) { if (type === 'click') return store.act('answerAgain'); }, async click() { return store.act('answerAgain'); } });

  const els = {
    hitl: () => panel(h),
    'hitl-title': () => text(() => h()?.title),
    'hitl-meta': () => node({ get textContent() { return h()?.meta ?? ''; }, get title() { return h()?.meta ?? ''; } }),
    'hitl-reason': () => text(() => h()?.reason),
    'hitl-actions': () => node({
      get hidden() { return !h()?.actions; },
      get childNodes() { return h()?.actions ? h().options.map(decision) : []; },
      querySelectorAll: () => (h()?.actions ? h().options.map(decision) : []),
      querySelector: (sel) => {
        const m = /data-decision="([^"]+)"/.exec(sel);
        const list = h()?.actions ? h().options.map(decision) : [];
        return (m ? list.find((b) => b.dataset.decision === m[1]) : list[0]) ?? null;
      },
    }),
    'hitl-feedback': () => node({ get hidden() { return !(h()?.actions && h()?.feedback.open); }, async fire(type) { if (type === 'submit') return store.act('sendFeedback'); } }),
    'hitl-text': () => node({
      get value() { return h()?.feedback.text ?? ''; },
      set value(v) { store.act('setFeedback', v); },
      getAttribute: (k) => (k === 'aria-invalid' && h()?.feedback.invalid ? 'true' : null),
      async fire(type, ev = {}) {
        if (type === 'input') return store.act('setFeedback', h()?.feedback.text ?? '');
        if (type !== 'keydown') return;
        if (ev.key === 'Escape') return store.act('cancelFeedback');
        if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) return store.act('sendFeedback');
      },
    }),
    'hitl-count': () => text(() => h()?.feedback.count),
    'hitl-cancel': () => node({ async fire(type) { if (type === 'click') return store.act('cancelFeedback'); } }),
    'hitl-send': () => node({ get disabled() { return Boolean(h()?.disabled); } }),
    'hitl-status': () => node({
      get textContent() { const t = h()?.status.text ?? ''; return h()?.status.again ? `${t} Answer again` : t; },
      get dataset() { return { tone: h()?.status.tone ?? '' }; },
      querySelector: () => (h()?.status.again ? again : null),
    }),
    'exit-panel': () => panel(x),
    'exit-title': () => text(() => x()?.title),
    'exit-aside': () => node({ get textContent() { return x()?.aside ?? ''; }, get title() { return x()?.asideTitle ?? ''; } }),
    'exit-hint': () => text(() => x()?.hint, true),
    'exit-tail': () => text(() => x()?.tail),
    'exit-dismiss': () => node({ async fire(type) { if (type === 'click') return store.act('dismissExit'); }, async click() { return store.act('dismissExit'); } }),
    recovery: () => panel(r),
    'recovery-title': () => text(() => r()?.title),
    'recovery-meta': () => node({ get textContent() { return r()?.meta ?? ''; }, get title() { return r()?.meta ?? ''; } }),
    'recovery-detail': () => text(() => r()?.detail),
    'recovery-error': () => text(() => r()?.error, true),
    'recovery-times': () => text(() => r()?.times, true),
    'recovery-status': () => text(() => r()?.status),
    'recovery-stop': () => button(() => r()?.stop, () => store.act('stopOrphan')),
    'recovery-release': () => button(() => r()?.release, () => store.act('release')),
    'recovery-check': () => button(() => r() && { shown: true, label: 'Check again' }, () => store.act('checkRecovery')),
    'release-note': () => text(() => s().releaseNote, true),
    'empty-cli': () => node({ get hidden() { return s().empty.enabled; } }),
    'empty-control': () => node({ get hidden() { return !s().empty.enabled; }, get dataset() { return { kind: s().empty.kind }; } }),
    'empty-control-title': () => text(() => s().empty.title),
    'empty-control-detail': () => text(() => s().empty.detail ?? 'start one with New run, or scranton run "..." in a terminal'),
  };

  function $(id) {
    if (cache.has(id)) return cache.get(id);
    if (!els[id]) return page$(id);
    const n = els[id]();
    cache.set(id, n);
    return n;
  }

  let seen = s().focus.seq;
  store.subscribe(() => {
    const f = s().focus;
    if (f.seq === seen) return;
    seen = f.seq;
    if (!f.to) return;
    const n = f.to === 'hitl-first' ? $('hitl-actions').childNodes[0] : f.to.startsWith('hitl-decision-') ? cache.get(f.to) ?? $('hitl-actions').querySelector(`[data-decision="${f.to.slice(14)}"]`) : $(f.to);
    n?.focus();
  });
  return $;
}

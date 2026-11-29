// The Follow up composer as its tests read it: the old element ids answered from thread.js's composer, anything else
// from the page's fake DOM. Focus follows the composer's requests as its island moves it (src/thread/followup.jsx).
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

export function followupProbe(composer, page$) {
  const s = () => composer.snapshot();
  const off = () => !s().shown;
  const els = {
    followup: node({
      get hidden() { return off(); }, get dataset() { return { off: String(s().off) }; },
      async fire(type) { if (type === 'submit') return composer.submit(); },
      async dispatch(type) { if (type === 'submit') return composer.submit(); },
      requestSubmit: () => composer.submit(),
    }),
    'followup-label': node({ get textContent() { return s().label; } }),
    'followup-text': node({
      get value() { return s().text; },
      set value(v) { composer.setText(v); },
      get disabled() { return s().textDisabled; },
      get placeholder() { return s().placeholder; },
      get maxLength() { return s().maxLength; },
      getAttribute: (k) => (k === 'aria-invalid' && s().invalid ? 'true' : null),
      async fire(type, ev = {}) {
        if (type === 'input') return composer.setText(s().text);
        if (type === 'keydown' && ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) return composer.submit();
      },
    }),
    'followup-count': node({ get textContent() { return s().count; } }),
    'followup-send': node({ get disabled() { return s().sendDisabled; }, get textContent() { return s().sendLabel; } }),
    'followup-options': node({ get disabled() { return s().optionsDisabled; }, async fire(type) { if (type === 'click') return composer.options(); } }),
    'followup-hint': node({ get textContent() { return s().hint; } }),
    'followup-status': node({ get textContent() { return s().status.text; }, get dataset() { return { tone: s().status.tone }; } }),
    'followup-fix': node({ get hidden() { return !s().fix; }, async fire(type) { if (type === 'click') return composer.fix(); } }),
  };
  for (const [id, n] of Object.entries(els)) n.id = id;
  let seen = s().focus.seq;
  composer.subscribe(() => {
    const f = s().focus;
    if (f.seq === seen) return;
    seen = f.seq;
    const to = { text: 'followup-text', fix: 'followup-fix', status: 'followup-status' }[f.to];
    if (to) els[to].focus();
  });
  return (id) => els[id] ?? page$(id);
}

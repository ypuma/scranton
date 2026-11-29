// The composers that message a running agent as their tests read them: each mount of chat-steer.js answers the
// element ids it was given (form, to, text, count, send, block, status) from its snapshot; anything else comes from
// the page's fake DOM. Focus follows each mount's requests as the island moves it (src/chat/steer-composer.jsx).
function node(fields) {
  const base = {
    hidden: false, textContent: '', disabled: false, dataset: {}, childNodes: [], title: '', attrs: new Map(),
    getAttribute(k) { return this.attrs.get(k) ?? null; },
    setAttribute(k, v) { this.attrs.set(k, String(v)); },
    removeAttribute(k) { this.attrs.delete(k); },
    async fire() {},
    focus() {
      // happy-dom's document (an island test earlier in the file) keeps its own focus: the probe's node is not in it
      try { globalThis.document.activeElement = this; } catch { /* read-only there */ }
    },
    isConnected: true,
  };
  return Object.defineProperties(base, Object.getOwnPropertyDescriptors(fields));
}

function nodesFor(m) {
  const s = () => m.snapshot();
  const off = () => !s().shown;
  return {
    form: node({
      get hidden() { return off(); }, get dataset() { return { off: String(s().off) }; },
      async fire(type) { if (type === 'submit') return m.submit(); },
      requestSubmit: () => m.submit(),
      contains: () => false,
    }),
    to: node({
      get value() { return s().to; },
      set value(v) { m.setTo(v); },
      get disabled() { return s().toDisabled; },
      get childNodes() { return s().recipients.length ? s().recipients.map((r) => ({ value: r.id, textContent: r.label })) : [{ value: '', textContent: 'no running instance' }]; },
      getAttribute: (k) => (k === 'aria-invalid' && s().invalid.to ? 'true' : null),
      async fire(type) { if (type === 'change') m.setTo(s().to); },
    }),
    text: node({
      get value() { return s().text; },
      set value(v) { m.setText(v); },
      getAttribute: (k) => (k === 'aria-invalid' && s().invalid.text ? 'true' : null),
      async fire(type, ev = {}) {
        if (type === 'input') return m.setText(s().text);
        if (type === 'keydown' && ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) return m.submit();
      },
    }),
    count: node({ get textContent() { return s().count; } }),
    send: node({ get disabled() { return s().sendDisabled; }, get textContent() { return s().sendLabel; } }),
    block: node({ get textContent() { return s().block; } }),
    status: node({ get textContent() { return s().status.text; }, get dataset() { return { tone: s().status.tone, unseen: String(s().status.unseen) }; } }),
  };
}

// mounts: the chat-steer.js mounts whose ids the probe answers
export function steerProbe(mounts, page$) {
  const byId = new Map();
  for (const m of mounts) {
    const ids = m.snapshot().ids;
    const nodes = nodesFor(m);
    for (const [part, id] of Object.entries(ids)) {
      nodes[part].id = id;
      byId.set(id, nodes[part]);
    }
    let seen = m.snapshot().focus.seq;
    m.subscribe(() => {
      const f = m.snapshot().focus;
      if (f.seq === seen) return;
      seen = f.seq;
      if (f.to) nodes[f.to === 'to' ? 'to' : 'text'].focus();
    });
  }
  return (id) => byId.get(id) ?? page$(id);
}

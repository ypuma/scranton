// The chat header as its tests read it: the old element ids answered from chat-head-store.js (names, Rename, the run
// picker, the empty state, the replay banner, the status line, the Chat | Dashboard switch and the Run toggle),
// anything else from the page's fake DOM. A press goes to the part's owner; focus follows the store's requests.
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

export function chatHeadProbe(store, page$) {
  const s = () => store.snapshot();
  const cache = new Map();
  const off = () => !s().thread.shown;
  const noChat = () => off() || !s().thread.chat;
  const text = (get, hidden = () => false, more = {}) => Object.defineProperties(node({ get textContent() { return get() ?? ''; }, get hidden() { return hidden(); } }),
    Object.getOwnPropertyDescriptors(more));
  const press = (part, ...args) => ({ async fire(type) { if (type === 'click') return store.press(part, ...args); }, async click() { return store.press(part, ...args); } });
  const els = {
    thread: () => node({ get hidden() { return off(); } }),
    'thread-project': () => text(() => s().name.project, () => off() || !s().name.project, { get title() { return s().name.projectTitle; } }),
    'thread-sep': () => node({ get hidden() { return noChat() || !s().name.project; } }),
    'thread-title': () => text(() => s().name.title, noChat, { get title() { return s().name.title; } }),
    'thread-state': () => text(() => s().name.state, noChat, { get dataset() { return s().name.loud ? { tone: 'loud' } : {}; } }),
    'thread-rename': () => text(() => 'Rename', () => noChat() || !s().name.rename, press('rename')),
    'thread-runs': () => node({ get hidden() { return noChat() || !s().picker.shown; }, get dataset() { return { choices: String(s().picker.choices.length) }; } }),
    'run-picker': () => node({
      get value() { return s().picker.value; },
      set value(v) { this.pending = v; },
      get disabled() { return s().picker.disabled; },
      get title() { return s().picker.title; },
      get childNodes() { return s().picker.choices.map((c) => ({ value: c.value, textContent: c.text, title: c.title })); },
      async fire(type) {
        if (type !== 'change') return;
        const v = this.pending ?? s().picker.value;
        this.pending = undefined;
        return store.press('picker', v);
      },
    }),
    'thread-empty': () => node({ get hidden() { return off() || s().thread.chat || !s().empty.shown; } }),
    'thread-empty-title': () => text(() => s().empty.title),
    'thread-empty-detail': () => text(() => s().empty.detail),
    'thread-empty-action': () => text(() => s().empty.action, () => !s().empty.action, press('emptyAction')),
    'thread-empty-accounts': () => node({ get hidden() { return !s().empty.accounts; } }),
    'thread-empty-accounts-open': () => node(press('accounts')),
    'replay-banner': () => node({ get hidden() { return noChat() || !s().banner.shown; } }),
    'replay-detail': () => text(() => s().banner.detail, () => false, { get title() { return s().banner.title; } }),
    'replay-back': () => node(press('back')),
    'thread-status': () => text(() => s().status.text, () => false, { get dataset() { return { tone: s().status.tone }; } }),
    'view-mode-toggle': () => node({ get hidden() { return !s().viewMode.offered; } }),
    'view-mode-chat': () => text(() => 'Chat', () => !s().viewMode.offered, { getAttribute: (k) => (k === 'aria-pressed' ? String(s().viewMode.mode === 'chat') : null), ...press('viewMode', 'chat') }),
    'view-mode-dash': () => text(() => s().viewMode.dash, () => !s().viewMode.offered, { getAttribute: (k) => (k === 'aria-pressed' ? String(s().viewMode.mode === 'dashboard') : null), ...press('viewMode', 'dashboard') }),
    'rail-toggle': () => node({
      get hidden() { return off() || !s().rail.shown; },
      getAttribute: (k) => ({ 'aria-expanded': String(s().rail.expanded), 'aria-controls': s().rail.controls, 'aria-haspopup': s().rail.popup ? 'dialog' : null })[k] ?? null,
      ...press('rail'),
    }),
    'rail-toggle-label': () => text(() => s().rail.label),
    'rail-toggle-fig': () => text(() => s().rail.fig),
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
    if (f.to) $(f.to)?.focus();
  });
  return $;
}

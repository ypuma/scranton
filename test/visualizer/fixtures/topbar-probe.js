// The top bar as its tests read it: the old element ids answered from topbar-store.js (the projects toggle, the run
// actions, Stop run, New run, the bell, the Accounts and Agents handles, the window controls), anything else from the
// page's fake DOM. A press goes to the part's owner; focus follows the store's requests as the island moves it.
function node(fields) {
  const base = {
    hidden: false, textContent: '', disabled: false, dataset: {}, childNodes: [], title: '', attrs: new Map(),
    getAttribute(k) { return this.attrs.get(k) ?? null; },
    setAttribute(k, v) { this.attrs.set(k, String(v)); },
    removeAttribute(k) { this.attrs.delete(k); },
    async fire() {},
    focus() { globalThis.document.activeElement = this; },
    isConnected: true,
    contains(n) { return n === this; },
  };
  return Object.defineProperties(base, Object.getOwnPropertyDescriptors(fields));
}

export function topbarProbe(store, page$) {
  const s = () => store.snapshot();
  const cache = new Map();
  // a button of the bar: hidden while its part (and, for the run controls, the run actions) is
  const button = (part, { hidden, attrs = () => ({}), text = () => '', title = () => s()[part].title ?? '' } = {}) => node({
    get hidden() { return hidden(); },
    get textContent() { return text(); },
    get title() { return title(); },
    get dataset() { return part === 'accounts' && s().accounts.login ? { login: 'active' } : {}; },
    getAttribute(k) { const v = attrs()[k]; return v === undefined || v === null ? null : String(v); },
    async fire(type) { if (type === 'click') return store.press(part); },
    async dispatch(type) { if (type === 'click') return store.press(part); },
    async click() { return store.press(part); },
  });
  const run = () => !s().actions.shown;
  const win = (id, method) => node({
    id,
    get dataset() {
      const w = s().windowControls;
      return { ...(w.hot === id ? { hot: 'true' } : {}), ...(id === 'win-maximize' && typeof w.maximized === 'boolean' ? { maximized: String(w.maximized) } : {}) };
    },
    getAttribute: (k) => (k === 'aria-label' ? { 'win-minimize': 'Minimize', 'win-maximize': s().windowControls.maximized ? 'Restore' : 'Maximize', 'win-close': 'Close' }[id] : null),
    async fire(type) { if (type === 'click') return store.press(method); },
  });
  const els = {
    topbar: () => node({ id: 'topbar', contains: (n) => [...cache.values()].includes(n) }),
    'run-actions': () => node({ get hidden() { return run(); } }),
    'new-run': () => button('newRun', { hidden: run, text: () => 'New run', attrs: () => ({ 'aria-disabled': String(s().newRun.disabled) }) }),
    'stop-run': () => button('stop', { hidden: () => run() || !s().stop.shown, text: () => s().stop.label, attrs: () => ({ 'aria-disabled': String(s().stop.disabled) }) }),
    'notify-toggle': () => button('bell', { hidden: () => !s().bell.shown, attrs: () => ({ 'aria-pressed': String(s().bell.pressed), 'aria-disabled': String(s().bell.disabled) }) }),
    'agents-open': () => button('agents', { hidden: () => !s().agents.shown }),
    'accounts-open': () => button('accounts', { hidden: () => !s().accounts.shown }),
    'accounts-mark': () => node({ get textContent() { return s().accounts.mark; } }),
    'nav-toggle': () => button('nav', { hidden: () => !s().nav.shown, attrs: () => ({ 'aria-expanded': String(s().nav.expanded) }) }),
    'nav-toggle-label': () => node({ get textContent() { return s().nav.label; } }),
    'nav-alert': () => node({ get hidden() { return !s().nav.alert; }, get textContent() { return String(s().nav.alert); } }),
    'window-controls': () => node({ get hidden() { return !s().windowControls.shown; } }),
    'win-minimize': () => win('win-minimize', 'minimize'),
    'win-maximize': () => win('win-maximize', 'toggleMaximize'),
    'win-close': () => win('win-close', 'close'),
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

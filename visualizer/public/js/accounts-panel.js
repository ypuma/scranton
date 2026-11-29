// Sign-in, API keys and custom providers (.enma/auth-contract.md): the Accounts drawer behind the top-bar button
// (the per-role model picker of the New run drawer is model-picker-store.js). Invisible unless the control API is on and the server
// answers /api/auth. The server opens the sign-in page itself; this page shows its address and can only ask the
// server to open it again. A typed key lives in its password field until it is sent, never anywhere else.
import { createAccountsStore, getJson } from './accounts-store.js';
import { createTopbarStore } from './topbar-store.js';

const $ = (id) => document.getElementById(id);

export { getJson };

// The Accounts drawer is an island (visualizer/src/accounts/) drawn from accounts-store.js; this keeps its handle in
// the top bar (topbar-store.js, shown by the view bar) in step with it. The returned object is the panel the page has
// always used.
export function createAccountsPanel({ getControl, confirm, onChange, topbar = createTopbarStore() }) {
  const announcer = $('control-announcer');
  const store = createAccountsStore({ getControl, confirm, onChange, announce: (text) => { announcer.textContent = text; } });
  const sync = () => {
    const b = store.snapshot().button;
    topbar.set('accounts', { shown: b.shown, login: b.login, title: b.title, mark: b.login ? '●' : '' });
  };
  store.subscribe(sync);
  sync();
  topbar.on('accounts', () => store.open());
  return {
    render: store.render, refresh: store.refresh,
    // returnTo is kept for callers; the drawer gives focus back to what opened it
    open: () => store.open(),
    available: store.available,
    accounts: store.accounts,
    store, topbar,
  };
}


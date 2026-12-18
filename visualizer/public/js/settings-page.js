// What Settings needs from the top bar (topbar-store.js): the notification bell (the run control owns the
// permission and the choice; Settings is its other handle) and whether this page may open Accounts and Agents.
import { createTopbarStore } from './topbar-store.js';
export function createSettingsPage({ topbar = createTopbarStore() } = {}) {
  const listeners = new Set();
  let snap = null;
  function read() {
    const t = topbar.snapshot();
    const controls = t.actions.shown;
    snap = {
      notify: {
        available: t.bell.shown && !t.bell.disabled,
        on: t.bell.shown && !t.bell.disabled && t.bell.pressed,
        hint: t.bell.hint || (!t.bell.shown ? 'not available in this window'
          : t.bell.disabled ? 'blocked for this page in the browser\'s site settings' : 'when a run needs you or ends'),
      },
      controls,
      accounts: controls && t.accounts.shown,
      agents: controls && t.agents.shown,
    };
    for (const fn of listeners) fn();
  }
  topbar.subscribe(read);
  read();
  return {
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    toggleNotify: () => topbar.press('bell'),
    openAccounts: () => topbar.press('accounts'),
    openAgents: () => topbar.press('agents'),
  };
}

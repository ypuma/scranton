// The view bar on the right edge: the two views of a chat, the side panels, the setup dialogs and Settings. It is an
// island drawn from viewbar-store.js. Chat, Dashboard, Agents and Accounts already have their owners and their rules
// (who may open what, what a pipeline chat calls its second view): this fills their parts from the chat header's
// switch (chat-head-store.js) and the top bar's handles (topbar-store.js) and presses them, so there is one place
// that decides. Thinking, the side panels and Settings are filled by their own modules.
import { createTopbarStore } from './topbar-store.js';
import { createChatHeadStore } from './chat-head-store.js';
import { createViewbarStore } from './viewbar-store.js';

export function createViewBar({ topbar = createTopbarStore(), head = createChatHeadStore(), viewbar = createViewbarStore() } = {}) {
  const sync = () => {
    const h = head.snapshot();
    const t = topbar.snapshot();
    const views = h.thread.shown && h.viewMode.offered;
    viewbar.set('chat', { shown: views, pressed: h.viewMode.mode === 'chat' });
    // a pipeline chat calls its second view Details
    viewbar.set('dash', { shown: views, pressed: h.viewMode.mode === 'dashboard', label: h.viewMode.dash || 'Dashboard' });
    viewbar.set('agents', { shown: t.actions.shown && t.agents.shown });
    viewbar.set('accounts', { shown: t.actions.shown && t.accounts.shown, login: t.accounts.login, mark: t.accounts.mark, title: t.accounts.title });
  };
  head.subscribe(sync);
  topbar.subscribe(sync);
  sync();
  viewbar.on('chat', () => head.press('viewMode', 'chat'));
  viewbar.on('dash', () => head.press('viewMode', 'dashboard'));
  viewbar.on('agents', () => topbar.press('agents'));
  viewbar.on('accounts', () => topbar.press('accounts'));
  return { viewbar };
}

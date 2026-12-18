// The view bar on the right edge without the DOM: the chat's two views (shown with the chat header's switch), the
// Thinking view, the side panels, the Agents and Accounts handles of the top bar, and Settings. Each owner fills its
// part and answers its press: viewbar.js (Chat, Dashboard, Agents, Accounts), thinking-view.js, side-panel.js and
// main.js (Settings). onPress(fn) hears every press (the Thinking view closes when a view of the chat is picked).
import { createPartsStore } from './parts-store.js';

export const VIEW_NAMES = { chat: 'Chat', dash: 'Dashboard', think: 'Thinking', plan: 'Plan', browser: 'Browser', changes: 'Changes', agents: 'Agents', accounts: 'Accounts', settings: 'Settings' };

const INITIAL = {
  chat: { shown: false, pressed: false },
  dash: { shown: false, pressed: false, label: 'Dashboard' },
  think: { shown: true, pressed: false },
  plan: { shown: true, pressed: false },
  browser: { shown: true, pressed: false },
  changes: { shown: true, pressed: false },
  agents: { shown: false },
  accounts: { shown: false, login: false, mark: '', title: 'Accounts' },
  settings: { shown: true },
};
export const VIEWBAR_IDS = Object.fromEntries(Object.keys(INITIAL).map((k) => [k, `bar-${k}`]));

export function createViewbarStore() {
  const store = createPartsStore(INITIAL, VIEWBAR_IDS);
  const heard = new Set();
  const press = store.press;
  store.press = (part, ...args) => {
    for (const fn of heard) fn(part);
    return press(part, ...args);
  };
  store.onPress = (fn) => heard.add(fn);
  return store;
}

// The top bar without the DOM. Each module that owns a part fills it and answers its press: the projects toggle
// (nav.js), the run actions, Stop run, New run and the notification bell (control-panel.js), the Accounts and Agents
// handles (accounts-panel.js, agents-panel.js; the view bar and Settings show them, the bar itself does not) and the
// window controls of the desktop app (window-controls.js). The top bar island draws the snapshot.
import { createPartsStore } from './parts-store.js';

const INITIAL = {
  nav: { shown: false, expanded: false, label: 'Show projects and chats', alert: 0, title: '' },
  actions: { shown: false },
  bell: { shown: false, pressed: false, disabled: false, title: '' },
  agents: { shown: false },
  accounts: { shown: false, login: false, title: 'Accounts', mark: '' },
  stop: { shown: false, disabled: false, label: 'Stop run', title: '' },
  newRun: { disabled: false, title: 'Start a run' },
  // maximized: null until the window answered
  windowControls: { shown: false, maximized: null, hot: null },
};
// the element ids of the parts that take focus
export const TOPBAR_IDS = { nav: 'nav-toggle', stop: 'stop-run', newRun: 'new-run' };

const hidden = (state, part) => (part === 'stop' ? !state.stop.shown || !state.actions.shown : part === 'newRun' ? !state.actions.shown : !state[part].shown);

export function createTopbarStore() {
  return createPartsStore(INITIAL, TOPBAR_IDS, hidden);
}

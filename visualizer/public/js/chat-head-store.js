// The chat header without the DOM: the project and chat names with the chat's state, Rename, the run picker, the
// empty state of a project or page without a chat, the banner of a replayed run and the status line (thread.js);
// the Chat | Dashboard switch, shown by the view bar (view-mode.js); and the Run toggle of the run rail
// (run-rail.js). The chat header island draws the snapshot.
import { createPartsStore } from './parts-store.js';

const INITIAL = {
  // shown: the header is on screen; chat: a chat is (the names, the picker and the banner belong to one)
  thread: { shown: false, chat: false },
  // task: a task chat, named as one (it has no project); host: what is said while it runs on this computer
  name: { project: '', projectTitle: '', title: '', state: '', loud: false, rename: false, task: false, host: '' },
  picker: { shown: false, choices: [], value: 'live', disabled: true, title: '' },
  // the empty state: { title, detail, action: label or '', alt: a second action's label or '', accounts: nobody is signed in }
  empty: { shown: false, title: '', detail: '', action: '', alt: '', accounts: false },
  banner: { shown: false, detail: '', title: '' },
  status: { text: '', tone: '' },
  // offered: a chat whose engine has a Chat view; dash: what its second view is called
  viewMode: { offered: true, mode: 'chat', dash: 'Dashboard' },
  rail: { shown: false, expanded: false, controls: 'run-rail', popup: false, label: 'Run', fig: '' },
};
export const CHAT_HEAD_IDS = { picker: 'run-picker', back: 'replay-back', rail: 'rail-toggle', title: 'thread-title' };

export function createChatHeadStore() {
  return createPartsStore(INITIAL, CHAT_HEAD_IDS, (state, part) => (part === 'back' ? !state.banner.shown : !state.thread.shown));
}

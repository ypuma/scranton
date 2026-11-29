// The Messages panel's list as the chat tests read it: the old ids answered from chat-panel.js's snapshot (the list
// with each message's delivery and sender, the note above it, the empty line and the tab count), anything else
// from page$. The island draws the same (visualizer/src/activity-panel/); activity-panel-island.test.js checks it.
export function messagesProbe(panel, page$) {
  const s = () => panel.snapshot();
  const node = (fields) => Object.defineProperties({ hidden: false, textContent: '', dataset: {} }, Object.getOwnPropertyDescriptors(fields));
  const els = {
    'chat-list': () => node({ get childNodes() { return s().messages.map((m) => node({ textContent: m.text, dataset: { delivery: m.delivery, human: String(m.human) } })); } }),
    'chat-aside': () => node({ get textContent() { return s().aside; } }),
    'chat-empty': () => node({ get hidden() { return s().messages.length > 0; } }),
    'tab-count-chat': () => node({ get textContent() { return String(s().count); } }),
  };
  const cache = new Map();
  return (id) => {
    if (!els[id]) return page$(id);
    if (!cache.has(id)) cache.set(id, els[id]());
    return cache.get(id);
  };
}

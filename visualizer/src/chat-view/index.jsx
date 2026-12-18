import { mountIsland } from '../islands.jsx';
import { ChatView } from './chat-view.jsx';

// host: inside the Chat view's section; store: chat-view.js; live: chat-live.js
export function mountChatView(host, { store, live, visible }) {
  return mountIsland(host, <ChatView store={store} live={live} visible={visible} />);
}

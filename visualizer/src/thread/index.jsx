import { mountIsland } from '../islands.jsx';
import { ChatHead } from './chat-head.jsx';

// store: chat-head-store.js
export function mountChatHead(host, { store }) {
  return mountIsland(host, <ChatHead store={store} />);
}

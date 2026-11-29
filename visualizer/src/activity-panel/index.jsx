import { mountIsland } from '../islands.jsx';
import { ActivityPanel } from './activity-panel.jsx';
import { MessagesList } from './messages.jsx';

// host: inside the activity section of the Dashboard; stores: see ActivityPanel
export function mountActivityPanel(host, { stores }) {
  return mountIsland(host, <ActivityPanel stores={stores} />);
}

// the Messages transcript alone (tests read it through it)
export function mountMessages(host, { store }) {
  return mountIsland(host, <MessagesList store={store} />);
}

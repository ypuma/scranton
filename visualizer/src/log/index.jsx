import { mountIsland } from '../islands.jsx';
import { EventLog } from './event-log.jsx';

// host: inside the Events tab panel; store: log.js
export function mountLog(host, { store }) {
  return mountIsland(host, <EventLog store={store} />);
}

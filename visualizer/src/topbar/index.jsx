import { mountIsland } from '../islands.jsx';
import { Topbar } from './topbar.jsx';

// store: topbar-store.js; updates: the update store, whose line sits in the bar
export function mountTopbar(host, { store, updates = null }) {
  return mountIsland(host, <Topbar store={store} updates={updates} />);
}

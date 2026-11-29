import { mountIsland } from '../islands.jsx';
import { AgentsDrawer } from './agents-drawer.jsx';

export function mountAgents(host, { store }) {
  return mountIsland(host, <AgentsDrawer store={store} />);
}

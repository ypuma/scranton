import { mountIsland } from '../islands.jsx';
import { ContextDrawer } from './context-drawer.jsx';

export function mountContext(host, { store }) {
  return mountIsland(host, <ContextDrawer store={store} />);
}

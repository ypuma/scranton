import { mountIsland } from '../islands.jsx';
import { DreamsDrawer } from './dreams-drawer.jsx';

export function mountDreams(host, { store }) {
  return mountIsland(host, <DreamsDrawer store={store} />);
}

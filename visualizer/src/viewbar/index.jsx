import { mountIsland } from '../islands.jsx';
import { Viewbar } from './viewbar.jsx';

// store: viewbar-store.js
export function mountViewbar(host, { store }) {
  return mountIsland(host, <Viewbar store={store} />);
}

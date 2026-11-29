import { mountIsland } from '../islands.jsx';
import { AccountsDrawer } from './accounts-drawer.jsx';

export function mountAccounts(host, { store }) {
  return mountIsland(host, <AccountsDrawer store={store} />);
}

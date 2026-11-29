import { mountIsland } from '../islands.jsx';
import { ConfirmDialog } from './confirm-dialog.jsx';

export function mountConfirm(host, { store }) {
  return mountIsland(host, <ConfirmDialog store={store} />);
}

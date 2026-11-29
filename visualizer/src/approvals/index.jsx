import { mountIsland } from '../islands.jsx';
import { Approvals } from './approvals.jsx';

// store: what createApprovals returns (approval-panel.js)
export function mountApprovals(host, { store }) {
  return mountIsland(host, <Approvals store={store} />);
}

import { mountIsland } from '../islands.jsx';
import { formatTokens, formatCost } from '/js/format.js';
import { RunLine, Alert } from './dashboard.jsx';

const FORMAT = { tokens: formatTokens, cost: formatCost };

// hosts: { runline, alert }; store: dashboard.js (the inboxes are in the Messages tab, src/activity-panel/)
export function mountDashboard(hosts, { store }) {
  return [
    mountIsland(hosts.runline, <RunLine store={store} format={FORMAT} />),
    mountIsland(hosts.alert, <Alert store={store} />),
  ];
}

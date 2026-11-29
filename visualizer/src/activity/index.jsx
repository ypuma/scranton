import { mountIsland } from '../islands.jsx';
import { BoardSheet } from './activity.jsx';

// hosts: { sheet } (the Dashboard's board and usage are in its work column, src/dash/, a pipeline chat's in its view,
// src/pipeline/); store: activity-store.js
export function mountActivity(hosts, { store }) {
  const roots = [];
  if (hosts.sheet) roots.push(mountIsland(hosts.sheet, <BoardSheet store={store} />));
  return roots;
}

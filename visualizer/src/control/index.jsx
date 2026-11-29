import { mountIsland } from '../islands.jsx';
import { RunPanels } from './panels.jsx';

// one island per place in the page's column: 'hitl', 'exit', 'recovery' (with the release note) and 'empty'
export function mountRunPanels(hosts, { store }) {
  return Object.entries(hosts).filter(([, host]) => host).map(([part, host]) => mountIsland(host, <RunPanels store={store} part={part} />));
}

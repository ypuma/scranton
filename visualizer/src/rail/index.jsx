import { mountIsland } from '../islands.jsx';
import { Rail, LiveLine } from './rail.jsx';

// rail: what createRunRail returns (run-rail.js); undo: what createUndo returns (undo-panel.js). Two places: the
// rail column with its drawer, and the live line above the composer.
export function mountRail(hosts, { rail, undo }) {
  const roots = [];
  if (hosts.rail) roots.push(mountIsland(hosts.rail, <Rail rail={rail} undo={undo} />));
  if (hosts.line) roots.push(mountIsland(hosts.line, <LiveLine rail={rail} />));
  return roots;
}

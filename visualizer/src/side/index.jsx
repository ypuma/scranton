import { mountIsland } from '../islands.jsx';
import { SidePanel } from './side-panel.jsx';

// host: where the side panel stands in the shell; side: side-panel.js
export function mountSide(host, { side }) {
  return mountIsland(host, <SidePanel side={side} />);
}

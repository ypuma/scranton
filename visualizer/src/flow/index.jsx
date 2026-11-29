import { mountIsland } from '../islands.jsx';
import { Flow } from './flow.jsx';

// host: where the Agents section's row goes; store: pipeline.js
export function mountFlow(host, { store }) {
  return mountIsland(host, <Flow store={store} />);
}

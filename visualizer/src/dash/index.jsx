import { mountIsland } from '../islands.jsx';
import { DashMain, LanesList } from './dash-main.jsx';

// host: where the Dashboard's work column goes; stores and actions: see DashMain
export function mountDashMain(host, { stores, actions }) {
  return mountIsland(host, <DashMain stores={stores} actions={actions} />);
}

// the lanes list alone (tests read the lanes through it)
export function mountLanes(host, { store, onMessage = () => {} }) {
  return mountIsland(host, <LanesList store={store} onMessage={onMessage} />);
}

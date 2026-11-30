import { mountIsland } from '../islands.jsx';
import { SkillsDrawer } from './skills-drawer.jsx';

export function mountSkills(host, { store }) {
  return mountIsland(host, <SkillsDrawer store={store} />);
}

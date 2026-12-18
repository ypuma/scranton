// The Settings drawer as an island (the update line is drawn by the top bar). The page creates the stores; see main.js.
import { mountIsland } from '../islands.jsx';
import { SettingsDrawer } from './settings-drawer.jsx';

// -> { open }: the view bar's Settings button calls it
export function mountSettings(host, { settings, page, updates, mcp = null, voice = null, confirm = null, returnFocus = null }) {
  let opener = null;
  const register = (fn) => { opener = fn; };
  mountIsland(host, <SettingsDrawer settings={settings} page={page} updates={updates} mcp={mcp} voice={voice} confirm={confirm}
    register={register} onClosed={() => returnFocus?.focus()} />);
  return { open: () => opener?.() };
}

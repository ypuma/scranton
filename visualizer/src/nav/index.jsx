import { mountIsland } from '../islands.jsx';
import { FormDialog } from './form-dialog.jsx';
import { Sidebar } from './sidebar.jsx';

// the sidebar's form dialogs; nav: what createNav returns (its dialog store and the folder picker)
export function mountNavDialogs(host, { nav }) {
  return mountIsland(host, <FormDialog store={nav.dialog} browse={nav.browse} />);
}

// the projects and chats sidebar, drawn from nav.view
export function mountSidebar(host, { nav }) {
  return mountIsland(host, <Sidebar view={nav.view} viewbar={nav.viewbar} />);
}

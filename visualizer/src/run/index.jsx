import { mountIsland } from '../islands.jsx';
import { RunDrawer } from './run-drawer.jsx';

// form: run-form-store.js, picker: model-picker-store.js, pipe: pipeline-form-store.js, onSubmit(): Start run
export function mountRun(host, { form, picker, pipe, onSubmit }) {
  return mountIsland(host, <RunDrawer form={form} picker={picker} pipe={pipe} onSubmit={onSubmit} />);
}

// The Agents drawer is an island (visualizer/src/agents/) drawn from agents-store.js; this keeps its handle in the top
// bar (topbar-store.js, shown by the view bar) in step with it. The returned object is the panel the page has always used.
import { createAgentsStore } from './agents-store.js';
import { createTopbarStore } from './topbar-store.js';

// confirm: the shared confirm dialog; onChange: an agent was created, changed or deleted (the New run drawer lists the gates)
export function createAgentsPanel({ getControl, confirm, onChange = () => {}, topbar = createTopbarStore() }) {
  const store = createAgentsStore({ getControl, confirm, onChange });
  const sync = () => topbar.set('agents', { shown: store.snapshot().button.shown });
  store.subscribe(sync);
  sync();
  topbar.on('agents', () => store.open());
  return {
    render: store.render, open: store.open, available: store.available,
    editing: store.editing, settings: store.settings, creating: store.creating,
    store, topbar,
  };
}

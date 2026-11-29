// The Context surface of a chat: the drawer (visualizer/src/context/) and the line in the Follow up composer
// (visualizer/src/thread/followup.jsx) are islands drawn from context-store.js. The returned object is the panel the
// page has always used.
import { createContextStore, request } from './context-store.js';

export { request };

// getProjects(): the sidebar's projects document; confirm: the shared confirm dialog; plannerModel(): the planner
// pick the Pipeline form will send, the recipient of a Pipeline chat's pack
export function createContextPanel({ getProjects = () => null, confirm = null, plannerModel = () => null } = {}) {
  const store = createContextStore({ getProjects, confirm, plannerModel });
  return {
    setScope: store.setScope, projects: store.projects, refresh: store.refresh, open: store.open, render: store.render,
    plannerChanged: store.plannerChanged, doc: store.doc, shown: store.shown,
    store,
  };
}

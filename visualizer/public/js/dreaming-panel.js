// The Dreams drawer is an island (visualizer/src/dreams/) drawn from dreaming-store.js; the returned object is the
// panel the page has always used.
import { createDreamingStore } from './dreaming-store.js';

// confirm: the shared confirm dialog; getProjects(): the sidebar's projects document; announce: the page's announcer
export function createDreamingPanel({ confirm, getProjects = () => null, announce = () => {} }) {
  const store = createDreamingStore({ confirm, getProjects, announce });
  return { open: store.open, projects: store.projects, render: store.render, project: store.project, showing: store.showing, store };
}

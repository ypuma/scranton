// The bridge to the Astryx islands in app/app.js (built from visualizer/src/). That bundle loads after this page's
// modules and provides each island by name; a module waits for the one it needs. Without a built bundle nothing
// is provided and the page keeps its own controls.
const provided = new Map();
const waiting = new Map();

export function provide(name, impl) {
  provided.set(name, impl);
  for (const resolve of waiting.get(name) ?? []) resolve(impl);
  waiting.delete(name);
}

export function island(name) {
  if (provided.has(name)) return Promise.resolve(provided.get(name));
  return new Promise((resolve) => waiting.set(name, [...(waiting.get(name) ?? []), resolve]));
}

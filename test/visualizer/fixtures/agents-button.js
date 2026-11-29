// The top-bar Agents button the panel keeps in step (agents-panel.js), as the only element it looks up.
export function installButton() {
  const listeners = [];
  const button = { hidden: true, addEventListener: (type, fn) => listeners.push(fn), click: () => listeners.forEach((fn) => fn()) };
  globalThis.document = { getElementById: (id) => (id === 'agents-open' ? button : null) };
  return button;
}

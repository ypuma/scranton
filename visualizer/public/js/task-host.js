// Whether a task chat runs on this computer without a sandbox: a per-viewer choice kept per chat in this browser.
// It holds for every follow-up of that chat until it is switched off, and asks for the acknowledgement each time it
// is switched on (the page does the asking). Storage may be blocked: the choice then lasts for this page only.
export const TASK_HOST_KEY = 'scranton.taskHost';
const MAX = 200;

function parse(raw) {
  try {
    const v = JSON.parse(raw ?? '');
    return Array.isArray(v) ? [...new Set(v.filter((k) => typeof k === 'string' && k && k.length <= 300))].slice(-MAX) : [];
  } catch {
    return [];
  }
}

// The storage adapter returns false from set() when persistence is blocked.
export function createTaskHost(storage) {
  // Keep a page-local choice only when the write could not be persisted.
  const fallback = new Map();
  const listeners = new Set();
  const stored = () => parse(storage?.get(TASK_HOST_KEY));
  return {
    get(key) {
      if (!key) return false;
      if (fallback.has(key)) return fallback.get(key);
      return stored().includes(key);
    },
    set(key, on) {
      if (!key) return;
      const list = stored().filter((k) => k !== key);
      const value = JSON.stringify((on ? [...list, key] : list).slice(-MAX));
      if (!storage || storage.set(TASK_HOST_KEY, value) === false) fallback.set(key, Boolean(on));
      else fallback.delete(key);
      for (const fn of listeners) fn();
    },
    storageChanged(key) {
      if (key !== TASK_HOST_KEY && key !== null) return;
      fallback.clear();
      for (const fn of listeners) fn();
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

// The desktop sidecar listens on a different port after each launch. Ordinary
// browsers keep the existing, origin-local behavior and never contact this API.
import { CLIENT_HEADERS, CONTROL_HEADERS } from './control.js';
import { validLayout } from './layout-data.js';

const URL = '/api/app/layout';

export function createLayoutStore({ fetcher = (...args) => globalThis.fetch(...args), storage = () => globalThis.localStorage } = {}) {
  const values = new Map(), pending = new Map();
  let desktop = false, writing = null, status = 'browser';
  const listeners = new Set();
  function saved(next) {
    if (status === next) return;
    status = next;
    for (const fn of listeners) fn();
  }

  // Hydrate before the islands mount. A slow or older sidecar cannot overwrite
  // a choice after first paint, or prevent the workspace from opening.
  async function connect(timeout = 600) {
    saved('local');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetcher(URL, { headers: CLIENT_HEADERS, cache: 'no-store', signal: controller.signal });
      if (!response.ok) return;
      const { entries } = await response.json();
      if (controller.signal.aborted || !entries || typeof entries !== 'object' || Array.isArray(entries)) return;
      for (const [key, value] of Object.entries(entries)) {
        if (validLayout(key, value) && !values.has(key)) values.set(key, value);
      }
      desktop = true;
      saved('desktop');
    } catch { /* Older sidecars and offline launches can use the origin's storage. */ }
    finally { clearTimeout(timer); }
  }

  async function flush() {
    try {
      while (pending.size) {
        const batch = [...pending].slice(0, 16);
        for (const [key] of batch) pending.delete(key);
        const body = JSON.stringify(Object.fromEntries(batch));
        try {
          const response = await fetcher(URL, {
            method: 'POST', headers: CONTROL_HEADERS, body, keepalive: body.length < 60000,
            signal: AbortSignal.timeout(6000),
          });
          saved(response.ok ? 'desktop' : 'local');
        } catch { saved('local'); }
      }
    }
    finally { writing = null; }
  }

  function get(key) {
    if (desktop && values.has(key)) return values.get(key);
    try { return storage().getItem(key); } catch { return null; }
  }

  function set(key, raw) {
    let saved = false;
    try { storage().setItem(key, raw); saved = true; } catch { /* Storage is optional. */ }
    if (!desktop || !validLayout(key, raw)) return saved;
    values.set(key, raw);
    pending.set(key, raw);
    // One writer, last update per key, no concurrent request can win out of order.
    writing ??= Promise.resolve().then(flush);
    return true;
  }

  return {
    connect, get, set,
    settled: () => writing ?? Promise.resolve(),
    snapshot: () => status,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}

export const layoutStore = createLayoutStore();

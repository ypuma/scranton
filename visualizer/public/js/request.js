import { CLIENT_HEADERS, CONTROL_HEADERS } from './control.js';

// Bound local reads, including a stalled response body. Callers own retries.
// A missing route (404) is distinguishable from a failed probe or invalid JSON.
export async function request(url, { body, signal, timeoutMs = 30000 } = {}) {
  const controller = new AbortController();
  function abort() {
    clearTimeout(deadline);
    controller.abort();
  }
  const deadline = setTimeout(abort, timeoutMs);
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  try {
    const options = body === undefined ? { headers: CLIENT_HEADERS }
      : { method: 'POST', headers: CONTROL_HEADERS, body: JSON.stringify(body) };
    const r = await fetch(url, { ...options, cache: 'no-store', signal: controller.signal });
    let data = null;
    try { data = await r.json(); } catch { /* empty or non-JSON body */ }
    controller.signal.throwIfAborted();
    return { ok: r.ok, status: r.status, data, headers: r.headers };
  } catch {
    return { ok: false, status: 0, data: null };
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener('abort', abort);
  }
}

// undefined is a failed read. null means this server has no such route.
export async function getJson(url, signal) {
  const { ok, status, data } = await request(url, { signal });
  return status === 404 ? null : ok ? data ?? undefined : undefined;
}

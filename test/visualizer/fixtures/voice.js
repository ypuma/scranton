// The voice API of the server and the timers, as the voice tests play them.
export const settle = async () => { for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r)); };

// the sizes pinned in voice-models.lock.json
export const FAST = { id: 'small-q5_1', label: 'Fast (small)', bytes: 190_085_487, installed: false };
export const PRECISE = { id: 'large-v3-turbo-q5_0', label: 'Precise (large-v3-turbo)', bytes: 574_041_195, installed: true };
export const FAST_HINT = 'Fast - default. About 4 s for 10 s of speech on the test machine.';
export const PRECISE_HINT = 'More precise, about 3x slower (about 11 s for 10 s of speech).';
export const status = (fields = {}) => ({ available: true, engine: { installed: true, version: '1.8.2' }, models: [FAST, PRECISE], model: PRECISE.id, language: 'auto', ...fields });
export const missing = (fields = {}) => status({ models: [FAST, { ...PRECISE, installed: false }], ...fields });
export const UNSUPPORTED = { available: false, reason: 'unsupported_platform', engine: { installed: false, version: null }, models: [], model: null, language: 'auto' };

// Timers the test fires by hand: run(ms) calls every timer of that delay; now is the clock micView reads.
export function fakeTimers() {
  let id = 0;
  const all = new Map();
  const clock = {
    now: 1_000_000,
    setTimeout: (fn, ms) => { all.set(++id, { fn, ms, repeat: false }); return id; },
    setInterval: (fn, ms) => { all.set(++id, { fn, ms, repeat: true }); return id; },
    clearTimeout: (i) => all.delete(i),
    clearInterval: (i) => all.delete(i),
    pending: (ms) => [...all.values()].filter((t) => t.ms === ms).length,
    run(ms) {
      for (const [k, t] of [...all]) {
        if (t.ms !== ms) continue;
        if (!t.repeat) all.delete(k);
        t.fn();
      }
    },
  };
  return clock;
}

// The voice routes. answer(call) may return a Response for a call it wants to decide; status() is the document.
export function fakeServer(doc, answer = () => null) {
  const calls = [];
  const state = { doc };
  const fetcher = async (url, init = {}) => {
    const call = { url, method: init.method ?? 'GET', headers: init.headers, body: init.body, credentials: init.credentials, signal: init.signal };
    calls.push(call);
    const custom = await answer(call, state);
    if (custom) return custom;
    if (url === '/api/voice/status') return typeof state.doc === 'number' ? new Response('', { status: state.doc }) : Response.json(state.doc);
    if (url === '/api/voice/settings') {
      state.doc = { ...state.doc, ...JSON.parse(init.body) };
      return Response.json(state.doc);
    }
    if (url.startsWith('/api/voice/models/')) return new Response(null, { status: call.method === 'DELETE' ? 204 : 202 });
    if (url.startsWith('/api/voice/transcribe')) return Response.json({ text: 'login bug', language: 'en', durationMs: 1200, model: PRECISE.id });
    return new Response('', { status: 404 });
  };
  return { fetcher, calls, state, voiceCalls: (path) => calls.filter((c) => c.url.startsWith(path)) };
}


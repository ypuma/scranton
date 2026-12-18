import { setImmediate } from 'node:timers/promises';

// For a guarded update, the complete observation and reservation must stay
// in the same event-loop turn. Admission has its own locked capacity check.
export function immediate(steps) {
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
    if (next.value) throw Error('This registry read requires asynchronous work');
  }
}

// Each projection has at most one running scan and one waiting group.
// New callers cannot reuse a scan that started before their request.
export function createRegistryReads(project, closing) {
  const running = new Set(), waiting = new Map();
  let revision = 0;
  const changed = () => { revision++; };
  const slice = () => performance.now() + 4 / running.size;

  async function render(kind, group) {
    const cancelled = () => {
      if (closing()) throw Object.assign(Error('Server is closing'), { status: 503 });
      return group.responses.every(response => response?.destroyed);
    };
    // Retry a scan crossed by a local edit or run transition. Keep a bound
    // under continuous activity. Reads are advisory and never grant a lease.
    for (let attempt = 0; ; attempt++) {
      if (cancelled()) return;
      const start = revision;
      const steps = project(kind, cancelled);
      let deadline = slice();
      try {
        for (;;) {
          const next = steps.next();
          if (next.done) return next.value;
          if (!next.value && performance.now() < deadline) continue;
          if (next.value) await next.value;
          await setImmediate();
          if (cancelled()) return;
          if (start !== revision && attempt < 2) break;
          deadline = slice();
        }
      } finally { steps.return(); }
    }
  }

  async function serve(kind) {
    running.add(kind);
    try {
      while (waiting.has(kind)) {
        const group = waiting.get(kind);
        waiting.delete(kind);
        try { group.resolve(await render(kind, group)); }
        catch (error) { group.reject(error); }
      }
    } finally { running.delete(kind); }
  }

  function read(kind, response) {
    if (!waiting.has(kind)) waiting.set(kind, { ...Promise.withResolvers(), responses: [] });
    const group = waiting.get(kind);
    group.responses.push(response);
    if (!running.has(kind)) void serve(kind);
    return group.promise;
  }
  return { read, changed, interactive: () => running.has('busy') || running.has('control') };
}

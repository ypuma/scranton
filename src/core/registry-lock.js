import { setTimeout as delay } from 'node:timers/promises';
import { tryPidGate } from './pid-gate.js';
import { sleepSync } from './util.js';

const conflict = message => Object.assign(Error(message), { status: 409 });
const contention = Symbol('registry contention');
const timeout = 5000;

export function createRegistryLock(data, { nonBlocking = false } = {}) {
  return function locked(write) {
    const deadline = performance.now() + timeout;
    for (;;) {
      const release = tryPidGate(data, 'registry');
      if (release) {
        try { return write(); }
        catch (error) {
          if (error?.[contention]) throw conflict('Nested registry mutation');
          throw error;
        } finally { release(); }
      }
      if (nonBlocking) throw Object.assign(conflict('Registry is busy'), { [contention]: true });
      if (performance.now() >= deadline) throw conflict('Registry is busy');
      sleepSync(20);
    }
  };
}

// Retry only a failed lock acquisition, before entering the write callback.
// The server must keep sending child heartbeats throughout the wait.
export function commitRegistry(write, cancelled) {
  const deadline = performance.now() + timeout;
  function attempt() {
    if (cancelled?.()) throw conflict('Server is closing');
    try { return write(); }
    catch (error) {
      const remaining = deadline - performance.now();
      if (!error?.[contention] || remaining <= 0) throw error;
      return delay(Math.min(20, remaining)).then(attempt);
    }
  }
  return attempt();
}

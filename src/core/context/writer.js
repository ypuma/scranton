import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { tryFileGate } from '../sqlite-gate.js';

export function withContextWriter(directory, checkPath, write) {
  const release = tryFileGate(path.join(directory, '.writer.sqlite'), checkPath);
  if (!release) throw Object.assign(Error('Project context is being saved. Try again.'), { status: 409, code: 'CONTEXT_BUSY' });
  try { return write(); } finally { release(); }
}

// A different CLI or desktop process can own the gate briefly. Retry only
// before entering the critical section, without stalling unrelated requests.
export function commitContext(write, attempt = 0) {
  try { return write(); }
  catch (error) {
    if (error.code !== 'CONTEXT_BUSY' || attempt >= 6) throw error;
    return delay(Math.min(100, 5 * 2 ** attempt)).then(() => commitContext(write, attempt + 1));
  }
}

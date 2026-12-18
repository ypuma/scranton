import { StringDecoder } from 'node:string_decoder';
import { maskDiagnostic } from './diagnostic-secrets.js';

// One decoder and one source window per pipe. Interleaving stderr and
// stdout first can split a credential, a character, or a terminal escape.
export function diagnosticOutput(values, { limit = 8192, onLines } = {}) {
  const keys = [...values];
  let edge = 0, pending = 0;
  for (const key of keys) {
    edge = Math.max(edge, key.length - 1);
    if (key.includes('\n')) pending = Math.max(pending, key.length - 1);
  }
  const capacity = limit * 2 + edge;
  const decoder = new StringDecoder('utf8');
  let buffer = '', clipped = false, done = false;
  function tail(live) {
    const text = maskDiagnostic(buffer, keys, '[REDACTED]', {
      trimStart: clipped ? edge : 0, trimEnd: live ? pending : 0,
    });
    const lines = live ? text.slice(0, text.lastIndexOf('\n') + 1) : text;
    return lines.slice(-limit).replace(/^[\uDC00-\uDFFF]/, '');
  }
  function append(text) {
    if (!text || done) return;
    buffer += text;
    if (buffer.length > capacity) {
      clipped = true;
      buffer = buffer.slice(-capacity);
    }
    if (onLines && text.includes('\n')) onLines(tail(true));
  }
  return {
    write(chunk) { if (!done) append(decoder.write(chunk)); },
    finish() {
      if (!done) {
        append(decoder.end());
        buffer = tail(false);
        done = true;
      }
      return buffer;
    },
  };
}

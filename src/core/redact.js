import { tailLines } from './util.js';
import { knownSecrets, maskDiagnostic } from './diagnostic-secrets.js';

export function errorText(value, env, cut = false) {
  let text = String(value ?? '');
  cut ||= text.length > 8192;
  const original = text, start = Math.max(0, text.length - 8192);
  text = text.slice(-8192);
  let marked = false;
  if (cut) {
    text = text.replace(/[\r\n]+$/, '');
    const newline = text.indexOf('\n');
    if (newline !== -1) {
      const p = start + (start > 0 && original[start - 1] === '\n' && !/^\r?\n/.test(text) && !/[:=][ \t"'\r]*$/.test(text.slice(0, newline)) ? 0 : newline + 1);
      let end = p;
      const limit = Math.max(0, p - 4096);
      while (end > limit && /\s/.test(original[end - 1])) end--;
      let previous = end > limit ? original.slice(Math.max(0, end - 256), end) : '';
      previous = previous.slice(previous.lastIndexOf('\n') + 1);
      text = text.slice(p - start);
      if (/[:=][ \t"'\r]*$/.test(previous)) text = text.replace(/^\s*[^\n]*(?:\n|$)/, '[redacted]\n');
    } else {
      // A label may precede the cut; the 256-character floor must not weaken quoted-value masking.
      const a = text.match(/^[^"']*["']|^\S+/)?.[0].length ?? 0;
      const b = text.match(/^[\s\S]{0,256}\S*/)[0].length;
      text = '[redacted]' + text.slice(Math.max(a, b));
      marked = true;
    }
  }
  return (marked ? '[cut] ' : '') + maskDiagnostic(text, knownSecrets(env)).slice(marked ? -2042 : -2048);
}

export function errorTail(value, env, cut = false) {
  return tailLines(errorText(value, env, cut), 8).slice(-2048);
}


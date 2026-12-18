import { stripVTControlCharacters } from 'node:util';
import { privateEnvironmentName } from './tools/environment.js';

export function knownSecrets(env) {
  const values = [];
  for (const [name, value] of Object.entries(env ?? {})) {
    if (/(?:^|_)MAX_(?:[A-Z0-9]+_)*TOKENS$/i.test(name) && /^\d+$/.test(value)) continue;
    if ((/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTHORIZATION|COOKIE/i.test(name) || privateEnvironmentName(name)) &&
        typeof value === 'string' && value.length >= 4 && !/^(?:true|false)$/i.test(value)) values.push(value);
  }
  return [...new Set(values)];
}

// Locate matches in the original text. Replacing a prefix first can expose
// the end of another credential, including overlaps of a value with itself.
export function maskValues(text, secrets, replacement = '[redacted]', start = 0, end = text.length) {
  return maskRanges(text, secrets, replacement, start, end, false);
}

// Each source supplies its next position only. Compute the union of the
// original intervals before inserting labels or clipping the visible text.
function maskRanges(text, secrets, replacement, start, end, diagnostics) {
  if (end <= start) return '';
  const matches = [];
  for (const key of secrets) {
    if (!key) continue;
    const at = text.indexOf(key, Math.max(0, start - key.length + 1));
    if (at >= 0 && at < end) matches.push({ key, at });
  }
  if (diagnostics) {
    for (const pattern of sensitive) {
      const cursor = { positions: text.matchAll(pattern) };
      if (nextPosition(cursor, start, end)) matches.push(cursor);
    }
  }
  if (!matches.length) return text.slice(start, end);
  if (matches.length === 1 && matches[0].key && start === 0 && end === text.length) {
    const { key, at } = matches[0];
    if (text.indexOf(key, at + 1) === -1) return text.slice(0, at) + replacement + text.slice(at + key.length);
    if (key.indexOf(key[0], 1) < 0) return text.replaceAll(key, replacement);
  }
  const parts = [];
  let cursor = start;
  while (matches.length) {
    let first = 0;
    for (let i = 1; i < matches.length; i++) if (matches[i].at < matches[first].at) first = i;
    const hit = matches[first];
    if (hit.at >= cursor || cursor === start) parts.push(text.slice(cursor, hit.at), replacement);
    cursor = Math.max(cursor, hit.until ?? hit.at + hit.key.length);
    if (hit.positions) {
      if (!nextPosition(hit, start, end)) matches.splice(first, 1);
    } else {
      hit.at = text.indexOf(hit.key, hit.at + 1);
      if (hit.at < 0 || hit.at >= end) matches.splice(first, 1);
    }
  }
  parts.push(text.slice(cursor, end));
  return parts.join('');
}

const valuePattern = /(?:"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)|'(?:[^'\\]|\\[\s\S])*(?:'|\\?$)|[^\s,;]+)/.source;
// A single optional capture names the part to keep, e.g. "password=".
// If that label is also a registered value, its own interval masks it.
const sensitive = [
  /(\b(?:set-cookie|cookie)\s*:[ \t]*)[^\r\n]+/gi,
  /(https?:\/\/)[^\s/@]+(?=@)/gi,
  /([?&](?:key|signature|credential)=)[^&#\s"']+/gi,
  new RegExp(/(?<![a-z0-9])((?:api[_-]?key|private[_-]?key|token|secret|password|authorization)\s*(?:["']\s*)?[:=]\s*)(?:(?:Bearer|Basic)\s+)?/.source + valuePattern, 'gi'),
  new RegExp(/(\bBearer\s+)/.source + valuePattern, 'gi'),
  /\b(?:sk|ghp|github_pat)[-_][A-Za-z0-9_-]{8,}/gi,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/gi,
];

function nextPosition(cursor, start, end) {
  for (;;) {
    const { value: match } = cursor.positions.next();
    if (!match || match.index >= end) return false;
    cursor.at = match.index + (match[1]?.length ?? 0);
    cursor.until = match.index + match[0].length;
    if (cursor.at >= end) return false;
    if (cursor.until > start && cursor.until > cursor.at) return true;
  }
}

function plain(text) {
  return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
}

export function maskDiagnostic(value, secrets = [], replacement = '[redacted]', { trimStart = 0, trimEnd = 0 } = {}) {
  const text = plain(String(value ?? ''));
  const keys = Array.from(secrets, plain);
  return maskRanges(text, keys, replacement, trimStart, text.length - trimEnd, true);
}

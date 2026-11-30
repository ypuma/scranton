// The session transcript: logical lines that keep their SGR colors, and ANSI-aware wrapping.
import { charWidth } from '../dashboard/text.js';

const SGR_RE = /^\x1b\[[0-9;]*m/;
// Any escape sequence: CSI, OSC, or a two-byte escape.
const ESCAPE_RE = /^\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/;
const TAB = 4;

/** Keeps only SGR color sequences, line feeds and printable text; CRLF and tabs are normalized. */
export function sanitizeOutput(text) {
  let out = '';
  for (let i = 0; i < text.length;) {
    const ch = text[i];
    if (ch === '\x1b') {
      const rest = text.slice(i);
      const sgr = SGR_RE.exec(rest);
      if (sgr) { out += sgr[0]; i += sgr[0].length; continue; }
      const other = ESCAPE_RE.exec(rest);
      i += other ? other[0].length : 1;
      continue;
    }
    if (ch === '\n') out += '\n';
    else if (ch === '\t') out += ' '.repeat(TAB);
    else if (ch === '\r') { /* CRLF becomes LF; a bare CR (redraw) is dropped */ }
    else if (/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/.test(ch)) { /* controls and bidi overrides */ }
    else out += ch;
    i += ch.length;
  }
  return out;
}

const RESET = '\x1b[0m';
const applySgr = (active, sgr) => (/^\x1b\[0*m$/.test(sgr) ? '' : active + sgr);

/**
 * Splits a line with SGR sequences into rows of at most `width` cells. Breaks at the last space that fits
 * (dropping that space); a run without spaces longer than a row is cut hard. Colors carry over to the
 * next row, and escape sequences and wide characters stay whole.
 */
export function wrapAnsi(line, width) {
  if (width < 1) return [line];
  const tokens = [];
  for (let i = 0; i < line.length;) {
    const sgr = line[i] === '\x1b' ? SGR_RE.exec(line.slice(i)) : null;
    if (sgr) { tokens.push({ t: sgr[0], w: 0, sgr: true }); i += sgr[0].length; continue; }
    const ch = String.fromCodePoint(line.codePointAt(i));
    tokens.push({ t: ch, w: charWidth(ch.codePointAt(0)), sgr: false });
    i += ch.length;
  }
  const rows = [];
  let start = '', row = [], used = 0;
  const activeAfter = (list) => list.reduce((a, tk) => (tk.sgr ? applySgr(a, tk.t) : a), start);
  const cells = (list) => list.reduce((n, tk) => n + tk.w, 0);
  const emit = (list, rest = list) => {
    const end = activeAfter(list);
    rows.push(start + list.map((tk) => tk.t).join('') + (end ? RESET : ''));
    start = activeAfter(rest);
    row = []; used = 0;
  };
  for (const tk of tokens) {
    if (!tk.sgr && used + tk.w > width && used > 0) {
      if (tk.t === ' ') { emit(row); continue; }
      const space = row.findLastIndex((x) => x.t === ' ');
      if (space >= 0 && cells(row.slice(0, space)) > 0) {
        const tail = row.slice(space + 1);
        emit(row.slice(0, space), row.slice(0, space + 1));
        for (const x of tail) { row.push(x); used += x.w; }
      }
      if (used + tk.w > width && used > 0) emit(row);
    }
    row.push(tk); used += tk.w;
  }
  const end = activeAfter(row);
  rows.push(start + row.map((tk) => tk.t).join('') + (end && row.some((tk) => !tk.sgr) ? RESET : ''));
  return rows;
}

const cache = new Map();
/** Wrapped rows of many lines, cached per width so a long transcript stays cheap to redraw. */
export function wrapLines(lines, width) {
  if (cache.size > 20000) cache.clear();
  const out = [];
  for (const line of lines) {
    const key = `${width}\0${line}`;
    let rows = cache.get(key);
    if (!rows) { rows = line === '' ? [''] : wrapAnsi(line, width); cache.set(key, rows); }
    for (const r of rows) out.push(r);
  }
  return out;
}

/** Stored lines plus the unfinished last line of command output (a prompt shows before its newline). */
export function createTranscript({ limit = 5000 } = {}) {
  let lines = [], partial = '', carry = '', echo = null, version = 0;
  const trim = () => { if (lines.length > limit) lines = lines.slice(lines.length - limit); };
  const emit = (text) => {
    const parts = text.split('\n');
    partial += parts[0];
    for (const part of parts.slice(1)) { lines.push(partial); partial = part; }
    trim();
  };
  // An answer is shown by the session; an echo of it from a terminal-mode reader is dropped once.
  const filterEcho = (text) => {
    if (!echo) return text;
    let out = '';
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (!echo) { out += text.slice(i); break; }
      if (echo.pos < echo.text.length && ch === echo.text[echo.pos]) { echo.held += ch; echo.pos++; continue; }
      if (echo.pos === echo.text.length && ch === '\n') { echo = null; continue; }
      out += echo.held + ch;
      echo = null;
    }
    return out;
  };
  return {
    get version() { return version; },
    /** Command output: raw text that may hold any terminal sequences. */
    write(text) {
      text = carry + String(text);
      // Keep an escape sequence cut between two writes for the next write.
      const cut = /\x1b(?:\[[0-?]*[ -/]*)?$/.exec(text);
      carry = cut ? cut[0] : '';
      if (cut) text = text.slice(0, cut.index);
      const shown = filterEcho(sanitizeOutput(text));
      if (shown) { emit(shown); version++; }
    },
    /** A whole line from the session itself (already styled). */
    add(line) {
      this.finish();
      for (const part of String(line).split('\n')) lines.push(part);
      trim();
      version++;
    },
    /** Shows an answer on the open prompt line and expects the reader's own echo of it. */
    answer(text, styled = text) {
      emit(`${styled}\n`);
      echo = { text: sanitizeOutput(text), pos: 0, held: '' };
      version++;
    },
    /** Ends the unfinished line, e.g. when a command ends without a final newline. */
    finish() {
      if (echo) { const held = echo.held; echo = null; if (held) emit(held); }
      if (partial) { lines.push(partial); partial = ''; trim(); version++; }
      carry = '';
    },
    clear() { lines = []; partial = ''; echo = null; carry = ''; version++; },
    lines() { return partial ? [...lines, partial] : lines.slice(); }
  };
}

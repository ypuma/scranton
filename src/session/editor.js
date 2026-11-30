// The input box's buffer: multi-line text, a cursor on code point boundaries and an in-memory history.
import { textWidth } from '../dashboard/text.js';

const prev = (text, i) => (i >= 2 && /[\udc00-\udfff]/.test(text[i - 1]) && /[\ud800-\udbff]/.test(text[i - 2]) ? i - 2 : Math.max(0, i - 1));
const next = (text, i) => (i < text.length ? i + String.fromCodePoint(text.codePointAt(i)).length : i);
const lineStart = (text, i) => text.lastIndexOf('\n', i - 1) + 1;
const lineEnd = (text, i) => { const at = text.indexOf('\n', i); return at < 0 ? text.length : at; };

/** Index in [start, end) whose display column is the closest at or before `column`. */
function atColumn(text, start, end, column) {
  let i = start, width = 0;
  while (i < end) {
    const j = next(text, i), w = textWidth(text.slice(i, j));
    if (width + w > column) break;
    width += w; i = j;
  }
  return i;
}

export function createEditor({ history = [], historyLimit = 500 } = {}) {
  let text = '', cursor = 0, index = history.length, draft = '';
  const entries = history.slice(-historyLimit);
  index = entries.length;
  const set = (value, at = value.length) => { text = value; cursor = at; };
  const column = () => textWidth(text.slice(lineStart(text, cursor), cursor));
  const recall = (to) => {
    if (to < 0 || to > entries.length || to === index) return;
    if (index === entries.length) draft = text;
    index = to;
    set(index === entries.length ? draft : entries[index]);
  };
  return {
    get text() { return text; },
    get cursor() { return cursor; },
    get empty() { return text === ''; },
    insert(value) {
      value = String(value).replace(/\r\n?/g, '\n');
      text = text.slice(0, cursor) + value + text.slice(cursor);
      cursor += value.length;
    },
    newline() { this.insert('\n'); },
    backspace() { if (!cursor) return; const at = prev(text, cursor); text = text.slice(0, at) + text.slice(cursor); cursor = at; },
    del() { if (cursor >= text.length) return; text = text.slice(0, cursor) + text.slice(next(text, cursor)); },
    left() { cursor = prev(text, cursor); },
    right() { cursor = next(text, cursor); },
    home() { cursor = lineStart(text, cursor); },
    end() { cursor = lineEnd(text, cursor); },
    /** Ctrl+U: removes the current line up to the cursor. */
    killStart() { const at = lineStart(text, cursor); text = text.slice(0, at) + text.slice(cursor); cursor = at; },
    /** Ctrl+K: removes the current line from the cursor on. */
    killEnd() { text = text.slice(0, cursor) + text.slice(lineEnd(text, cursor)); },
    /** Ctrl+W: removes the word before the cursor and the spaces after it. */
    killWord() {
      let at = cursor;
      while (at > 0 && /[ \t]/.test(text[at - 1])) at--;
      while (at > 0 && !/[\s]/.test(text[at - 1])) at = prev(text, at);
      text = text.slice(0, at) + text.slice(cursor); cursor = at;
    },
    /** Up: previous line of the input, else the previous history entry. */
    up() {
      const start = lineStart(text, cursor);
      if (start === 0) { recall(index - 1); return; }
      const col = column(), above = lineStart(text, start - 1);
      cursor = atColumn(text, above, start - 1, col);
    },
    down() {
      const end = lineEnd(text, cursor);
      if (end === text.length) { recall(index + 1); return; }
      const col = column();
      cursor = atColumn(text, end + 1, lineEnd(text, end + 1), col);
    },
    /** Enter right after a backslash continues the input instead of sending it. */
    continues() {
      if (cursor === 0 || text[cursor - 1] !== '\\') return false;
      text = text.slice(0, cursor - 1) + '\n' + text.slice(cursor);
      return true;
    },
    clear() { set(''); index = entries.length; draft = ''; },
    /** Returns the text for sending and remembers it. */
    take() {
      const value = text;
      if (value.trim() && entries.at(-1) !== value) { entries.push(value); if (entries.length > historyLimit) entries.shift(); }
      this.clear();
      return value;
    },
    /** Tab: completes a slash command from `candidates(text)`; returns the matches. */
    complete(candidates) {
      if (cursor !== text.length) return [];
      const matches = candidates(text);
      if (matches.length === 1) set(`${matches[0]} `);
      else if (matches.length > 1) {
        let common = matches[0];
        for (const m of matches) while (!m.startsWith(common)) common = common.slice(0, -1);
        if (common.length > text.length) set(common);
      }
      return matches;
    },
    get history() { return entries.slice(); }
  };
}

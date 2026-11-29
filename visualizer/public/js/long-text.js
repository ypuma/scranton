// Long text made readable, for every panel that shows what a model or a tool wrote: how many lines a text takes
// and whether it is worth folding, text that is a payload (JSON, fenced code) set as code, the lines of a code
// block with their indent, and the parts a file path wraps between. Pure, so Node can test it; the islands draw it
// (visualizer/src/shared/text.jsx, fold.jsx).
import { parseMarkdown } from './chat-markdown.js';

// a folded text shows about this many lines
export const FOLD_LINES = 12;
// a text only a few lines longer is shown whole: folding it would hide less than its button takes
export const FOLD_SLACK = 4;
// what a line of the reading column holds, for counting the lines a paragraph wraps to
export const WRAP_CHARS = 68;
const TAB_COLUMNS = 2;
// a deeper indent still hangs, but only this far: the text needs the rest of the line
const INDENT_MAX = 24;

// The lines the text takes in a reading column: its own, and the ones a long line wraps to.
export function countLines(text, wrap = WRAP_CHARS) {
  return String(text ?? '').split('\n').reduce((n, line) => n + Math.max(1, Math.ceil(line.length / wrap)), 0);
}

export function isFoldable(lines, limit = FOLD_LINES) {
  return lines > limit + FOLD_SLACK;
}

export function foldWord(open, lines) {
  return open ? 'Show less' : `Show all (${lines} lines)`;
}

// Text that is one JSON object or array (a plan, a tool result) -> the text to set as code, else null. Only what
// JSON itself would write back the same is laid out again, so no number or key of the model is ever altered.
export function jsonPayload(text) {
  const t = String(text ?? '').trim();
  if (!/^[[{][\s\S]*[\]}]$/.test(t)) return null;
  try {
    const value = JSON.parse(t);
    return JSON.stringify(value) === t ? JSON.stringify(value, null, 2) : t;
  } catch {
    return null;
  }
}

// A text still being written that starts like a payload: set in the code face before it can be parsed.
export function looksStructured(text) {
  return /^\s*(?:```|[[{]\s*(?:$|["\n[{\]}]))/.test(String(text ?? ''));
}

// The blocks of a text: the Markdown subset, or one code block for a text that is JSON as a whole.
export function richBlocks(text) {
  const json = jsonPayload(text);
  return json === null ? parseMarkdown(text) : [{ type: 'code', lang: 'json', text: json }];
}

// The lines of a code block, each with the columns of its indent. -> [{ indent, text }]
export function codeLines(text) {
  return String(text ?? '').split('\n').map((line) => {
    const lead = /^[ \t]*/.exec(line)[0];
    const columns = [...lead].reduce((n, c) => n + (c === '\t' ? TAB_COLUMNS : 1), 0);
    return { indent: Math.min(columns, INDENT_MAX), text: line };
  });
}

// The folders and the name of a path, each ending in its separator: where the path may wrap.
export function pathParts(path) {
  return String(path ?? '').match(/[^\\/]*[\\/]+|[^\\/]+/g) ?? [''];
}


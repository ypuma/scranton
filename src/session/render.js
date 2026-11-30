// One frame of the session screen as an array of lines; pure, so it is tested without a terminal.
import { fitSegments, makePainter, renderSegments, spread, stripAnsi, textWidth, truncate, truncateStart, charWidth } from '../dashboard/text.js';
import { wrapLines } from './transcript.js';

const SPINNER = { unicode: ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'], ascii: ['|', '/', '-', '\\'] };
const BOX = { unicode: { tl: '╭', tr: '╮', bl: '╰', br: '╯', h: '─', v: '│', sep: ' · ' }, ascii: { tl: '+', tr: '+', bl: '+', br: '+', h: '-', v: '|', sep: ' | ' } };
const MIN_WIDTH = 24, MIN_HEIGHT = 7;

const seconds = (ms) => { const s = Math.floor(ms / 1000); return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`; };

/** Visual rows of the input text at `width` cells, and where the cursor is among them. */
export function layoutInput(text, cursor, width) {
  const rows = [];
  let row = '', used = 0, cursorRow = 0, cursorCol = 0;
  for (let i = 0; i <= text.length;) {
    if (i === cursor) { cursorRow = rows.length; cursorCol = used; }
    if (i === text.length) break;
    const ch = String.fromCodePoint(text.codePointAt(i));
    if (ch === '\n') { rows.push(row); row = ''; used = 0; i += 1; continue; }
    const w = charWidth(ch.codePointAt(0));
    if (used + w > width) {
      rows.push(row); row = ''; used = 0;
      if (i === cursor) { cursorRow = rows.length; cursorCol = 0; }
    }
    row += ch; used += w; i += ch.length;
  }
  rows.push(row);
  // A cursor after a full row is shown at the start of the next one.
  if (cursorCol >= width) { cursorRow++; cursorCol = 0; if (cursorRow >= rows.length) rows.push(''); }
  return { rows, cursorRow, cursorCol };
}

/** Which part of a long list to show so the selected row is visible. */
export function listWindow(count, selected, size) {
  const first = Math.min(Math.max(0, selected - size + 1), Math.max(0, count - size));
  return { first, last: Math.min(count, first + size) };
}

/**
 * The selector panel in place of the transcript and the input box.
 * panel: { title, filter (string, or undefined when there is no filter line), rows: [{ cells: [..], note, muted }], selected, notes: [..], loading }
 */
function renderPanel(state, out, { width, height, paint, box, ell, line }) {
  const sep = (t) => String(t ?? '').replaceAll(' · ', box.sep);
  const panel = state.panel, notes = (panel.notes ?? []).map(sep);
  const rows = (panel.rows ?? []).map((r) => ({ ...r, cells: r.cells.map(sep), note: sep(r.note) }));
  const area = height - 2, fixed = 1 + (panel.filter !== undefined ? 1 : 0) + notes.length + 1;
  const listSize = area - fixed;
  const small = () => Object.assign([truncate('Window too small for the session; enlarge it.', Math.max(1, width), ell)], { cursor: null, maxScroll: 0, scroll: 0 });
  if (listSize < 1) return small();
  const { first, last } = listWindow(rows.length, panel.selected ?? 0, listSize);
  const more = rows.length > listSize ? ` (${(panel.selected ?? 0) + 1} of ${rows.length})` : '';
  out.push(line([[sep(panel.title), 'bold'], [more, 'dim']]));
  let cursor = null;
  if (panel.filter !== undefined) {
    const shown = truncateStart(panel.filter, Math.max(1, width - 10), ell);
    out.push(line([['Filter: ', 'dim'], [shown, null]]));
    cursor = { row: out.length - 1, col: Math.min(width - 1, 8 + textWidth(shown)) };
  }
  const widths = [];
  // The first column is what the user picks (a model id): it keeps its full text while half the width holds it.
  const firstCap = Math.max(24, Math.floor(width / 2));
  for (const row of rows) row.cells.forEach((cell, i) => { widths[i] = Math.min(Math.max(widths[i] ?? 0, textWidth(cell)), i === 0 ? firstCap : 34); });
  if (panel.loading) out.push(line([['Loading...', 'dim']]));
  for (let i = first; i < last; i++) {
    const row = rows[i], selected = i === panel.selected;
    const segs = [[selected ? '> ' : '  ', selected ? 'bold' : null]];
    row.cells.forEach((cell, c) => {
      const last = c === row.cells.length - 1;
      // Single-column lists align their notes; wider rows leave the last column unpadded.
      const fit = truncate(cell, widths[c], ell);
      const text = last && (!row.note || row.cells.length > 1) ? cell : fit + ' '.repeat(Math.max(0, widths[c] - textWidth(fit)));
      segs.push([c ? '  ' : '', null], [text, c === 0 ? (selected ? 'bold' : null) : 'dim']);
    });
    if (row.note) segs.push(['  ', null], [`[${row.note}]`, row.muted ? 'dim' : null]);
    const fitted = fitSegments(segs, width, ell);
    out.push(selected ? paint(renderSegments(fitted, (t) => t), 'inverse') : renderSegments(fitted, paint));
  }
  for (let i = out.length; i < 1 + area - notes.length; i++) out.push('');
  for (const note of notes) out.push(line([[note, 'dim']]));
  const status = state.status ?? {};
  out.push(line([[sep(status.hint ?? panel.keys), 'dim']]));
  return Object.assign(out, { cursor, maxScroll: 0, scroll: 0 });
}

/**
 * state: { header: { folder, project, engine, chat }, lines, scroll, input: { text, cursor, placeholder },
 *          status: { running: { label, elapsedMs, stopping, frame } | null, hint } }
 * Returns the lines, with `.cursor` ({ row, col }, 0-based, or null) and `.maxScroll` / `.scroll`.
 */
export function renderFrame(state, { width = 80, height = 24, color = true, ascii = false } = {}) {
  const paint = makePainter(color), box = BOX[ascii ? 'ascii' : 'unicode'], ell = ascii ? '...' : '…';
  if (width < MIN_WIDTH || height < MIN_HEIGHT) {
    const frame = [truncate('Window too small for the session; enlarge it.', Math.max(1, width), ell)];
    return Object.assign(frame, { cursor: null, maxScroll: 0, scroll: 0 });
  }
  const line = (segs) => renderSegments(fitSegments(segs, width, ell), paint);
  const out = [];

  const h = state.header ?? {};
  const parts = [[h.project ?? 'no project yet', null], [h.engine ?? '', null], [h.chat ?? 'new chat', null]].filter(([t]) => t);
  const tail = parts.flatMap(([t], i) => [[box.sep, 'dim'], [t, i === 2 ? 'dim' : null]]);
  const fixed = textWidth('Scranton  ') + tail.reduce((n, [t]) => n + textWidth(t), 0);
  const folder = truncateStart(h.folder ?? '', Math.max(8, Math.min(textWidth(h.folder ?? ''), width - fixed)), ell);
  out.push(line([['Scranton', 'bold'], ['  ', null], [folder, 'dim'], ...tail]));

  if (state.panel) return renderPanel(state, out, { width, height, paint, box, ell, line });
  const input = state.input ?? { text: '', cursor: 0 };
  const textWidthIn = width - 6;
  const layout = layoutInput(input.text, input.cursor, textWidthIn);
  const maxRows = Math.max(1, Math.floor(height / 3) - 2);
  const shownRows = Math.min(layout.rows.length, maxRows);
  const first = Math.min(Math.max(0, layout.cursorRow - shownRows + 1), layout.rows.length - shownRows);
  const area = height - 2 - (shownRows + 2);

  let rows = wrapLines(color ? state.lines ?? [] : (state.lines ?? []).map(stripAnsi), width);
  const maxScroll = Math.max(0, rows.length - area);
  const scroll = Math.min(Math.max(0, state.scroll ?? 0), maxScroll);
  const end = rows.length - scroll;
  rows = rows.slice(Math.max(0, end - area), end);
  for (const r of rows) out.push(color ? r : stripAnsi(r));
  for (let i = rows.length; i < area; i++) out.push('');

  const status = state.status ?? {};
  let left;
  if (status.running) {
    const r = status.running, frames = SPINNER[ascii ? 'ascii' : 'unicode'];
    left = [[frames[(r.frame ?? 0) % frames.length], null], [' ', null],
      [r.stopping ? `Stopping ${r.label}` : `Running ${r.label}`, 'bold'], [`${box.sep}${seconds(r.elapsedMs ?? 0)}`, 'dim'],
      [r.stopping ? `${box.sep}${r.hint ?? 'waiting for it to finish'}` : `${box.sep}Ctrl+C stops${box.sep}type to answer its prompts`, 'dim']];
  } else left = [[status.hint ?? `/help commands${box.sep}PgUp/PgDn scroll${box.sep}Ctrl+D exits`, 'dim']];
  const right = scroll > 0 ? [[`${scroll} newer line${scroll === 1 ? '' : 's'} below${box.sep}PgDn`, 'inverse']] : [];
  out.push(renderSegments(spread(left, right, width, ell), paint));

  const inner = width - 2;
  out.push(paint(box.tl + box.h.repeat(inner) + box.tr, 'dim'));
  for (let i = first; i < first + shownRows; i++) {
    const marker = i === 0 ? '> ' : '  ';
    const text = layout.rows[i];
    const empty = !input.text && i === 0 && input.placeholder;
    const body = empty ? paint(truncate(input.placeholder, textWidthIn, ell), 'dim') : text;
    const pad = ' '.repeat(Math.max(0, textWidthIn - (empty ? textWidth(truncate(input.placeholder, textWidthIn, ell)) : textWidth(text))));
    out.push(`${paint(box.v, 'dim')} ${paint(marker, 'bold')}${body}${pad} ${paint(box.v, 'dim')}`);
  }
  out.push(paint(box.bl + box.h.repeat(inner) + box.br, 'dim'));

  const cursor = { row: 1 + area + 1 + 1 + (layout.cursorRow - first), col: 4 + layout.cursorCol };
  return Object.assign(out, { cursor, maxScroll, scroll });
}

// What the board says beyond its model (.enma/live-activity-contract.md section 5): a card's tone, its gate glyphs
// and its attempt line. The islands draw the board (visualizer/src/shared/board.jsx) from activity-model.js.
import { STATUS_GLYPH, GATE_GLYPH } from './pipeline.js';
import { statusTone } from './status-tone.js';

// a gate on a card: its result in the glyphs the lanes use, or that it runs or has not run yet
export const GATE_MARK = { ...GATE_GLYPH, running: STATUS_GLYPH.thinking, pending: STATUS_GLYPH.idle };
export const GATE_WORD = { passed: 'passed', failed: 'failed', blocked: 'blocked', error: 'error', running: 'running', pending: 'not run yet' };
const COLUMN_TONE = { todo: 'quiet', in_progress: 'run', in_review: 'run', blocked: 'warn', done: 'ok' };

// The tone of a card's state badge: its column says it, and a state that names a failure ("failed", "lane
// failed") is one in any column.
export function cardTone(card) {
  const failed = String(card.state ?? '').split(' ').some((word) => statusTone(word) === 'bad');
  return failed ? 'bad' : COLUMN_TONE[card.column] ?? 'quiet';
}

// "cycle 3 · 2 failed" for a milestone, "attempt 2 · 1 failed" for a pipeline step; '' before the first one. A
// milestone with a progress check counts the cycles without progress instead: "cycle 3 · no progress 1 of 2 · ..."
export function attemptText(card, kind) {
  if (!card.attempt) return '';
  const count = card.check?.meter || (card.failed ? `${card.failed} failed` : '');
  return [`${kind === 'step' ? 'attempt' : 'cycle'} ${card.attempt}`, count].filter(Boolean).join(' · ');
}

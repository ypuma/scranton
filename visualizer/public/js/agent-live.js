// What stands under an agent's line in the run rail and in an instance lane: the tail of what its model is
// producing (reasoning, else its answer), clamped to the newest lines, and the files it last touched. The islands
// draw it (visualizer/src/shared/text.jsx LiveBlock): model text only as text, and no live region.
export const TAIL_LINES = 3;
export const TAIL_CHARS = 220;
export const FILE_WORD = { read: 'read', write: 'wrote', edit: 'edited' };

// more than the clamp shows: the box offers to open
export function tailIsLong(t) {
  return Boolean(t) && (t.cut === true || t.body.length > TAIL_CHARS || t.body.split('\n').length > TAIL_LINES);
}

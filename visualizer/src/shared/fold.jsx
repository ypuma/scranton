// A long block folded to its first lines (public/js/long-text.js says when a text is worth it): the box carries
// data-clamp (open or closed), and a button under it opens or closes it. A pinned block (one that is still
// growing and being read) is never folded.
import { FOLD_LINES, isFoldable, foldWord } from '/js/long-text.js';

// -> the box's data-clamp: 'open' | 'closed' | undefined (short, or pinned)
export function clampOf({ lines, open, pinned = false, limit = FOLD_LINES }) {
  return isFoldable(lines, limit) && !pinned ? (open ? 'open' : 'closed') : undefined;
}

// rest: further attributes of the button (data-focus)
export function FoldMore({ lines, open, pinned = false, limit = FOLD_LINES, onToggle, ...rest }) {
  const long = isFoldable(lines, limit);
  return (
    <button type="button" className="msg-more clamp-more" hidden={!long || pinned} aria-expanded={open} onClick={() => onToggle(!open)} {...rest}>
      {foldWord(open, lines)}
    </button>
  );
}

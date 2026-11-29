// Copy to the clipboard: the one function every copy button uses (the islands draw the button,
// visualizer/src/shared/text.jsx), and how long it says whether it worked. What is copied is the text the caller
// hands over, never markup.
export const COPIED_MS = 1600;

// Without the clipboard API (an insecure origin, an older web view) or when it refuses: a text area that is
// selected and copied by the document. Inside a modal dialog it has to live in the dialog, the rest is inert.
function copyBySelection(value, doc) {
  if (typeof doc?.execCommand !== 'function' || !doc.body) return false;
  const held = doc.activeElement;
  let selection = null;
  let ranges = [];
  try {
    selection = doc.getSelection?.();
    ranges = Array.from({ length: selection?.rangeCount ?? 0 }, (_, i) => selection.getRangeAt(i).cloneRange());
  } catch {
    selection = null;
  }
  const area = doc.createElement('textarea');
  area.className = 'copy-sink';
  area.value = value;
  area.tabIndex = -1;
  area.setAttribute('readonly', '');
  area.setAttribute('aria-hidden', 'true');
  (held?.closest?.('dialog') ?? doc.body).append(area);
  try {
    area.select();
    return doc.execCommand('copy') === true;
  } catch {
    return false;
  } finally {
    area.remove();
    try { held?.focus?.({ preventScroll: true }); } catch {}
    // Focus can change the selection too, so restore the saved ranges last.
    try {
      if (typeof selection?.removeAllRanges === 'function' && typeof selection?.addRange === 'function') {
        selection.removeAllRanges();
        for (const range of ranges) selection.addRange(range);
      }
    } catch {}
  }
}

// -> Promise<boolean>: whether the text is on the clipboard. Never throws.
export async function copyText(text, { clipboard = globalThis.navigator?.clipboard, doc = globalThis.document } = {}) {
  const value = String(text ?? '');
  try {
    if (typeof clipboard?.writeText === 'function') {
      await clipboard.writeText(value);
      return true;
    }
  } catch {
    // refused (no permission, the page lost the focus): the other way below
  }
  try {
    return copyBySelection(value, doc);
  } catch {
    return false;
  }
}

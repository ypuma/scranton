// A mouse click on macOS need not focus a button. Capture the launcher before
// opening a modal so the layer can restore keyboard focus after dismissal.
export function dialogTrigger(open) {
  return event => {
    event.currentTarget.focus({ preventScroll: true });
    open();
  };
}

export const revealField = el => {
  for (let node = el; node; node = node.parentElement) {
    if (node.tagName === 'DETAILS' && !node.open && !(el?.tagName === 'SUMMARY' && el.parentElement === node)) node.open = true;
  }
};

// Reveal nested settings before attempting focus. Disabled controls fall back
// to the corresponding diagnostic so keyboard users can still read it.
export function focusField(el, fallback) {
  revealField(el);
  const target = el?.isConnected && !el.disabled && !el.closest('[hidden], [inert], [aria-disabled="true"]') ? el : fallback;
  if (!target) return;
  target.focus({ preventScroll: true });
  target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}

// Some WebKit keyboards report 229 while accepting an IME candidate.
export const shortcutKey = ev => !ev.nativeEvent?.isComposing && ev.keyCode !== 229 && !ev.repeat;
export const submitKey = ev => ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey) && shortcutKey(ev);

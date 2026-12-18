// The server supplies the exact normalized arguments. Never read a file for a
// preview or put its proposed contents into the live announcement.
export function reviewRequest({ tool, args }, view, access) {
  const path = typeof args.path === 'string' && args.path || view.text;
  if (access) {
    return {
      target: access.asked ? access.path : path,
      reason: typeof args.reason === 'string' && args.reason || access.reason,
    };
  }
  if (tool === 'bash' || tool === 'powershell') {
    const command = args.command ?? args.cmd;
    return { target: typeof command === 'string' && command || view.text };
  }
  if (tool === 'write') return { target: path, content: typeof args.content === 'string' ? args.content : undefined,
    ...(args.replaceUnread === true && { replaceUnread: true }) };
  if (tool === 'edit') {
    const edits = Array.isArray(args.edits) ? args.edits : [{ oldText: args.oldText, newText: args.newText }];
    return { target: path, edits: edits.filter(e => typeof e?.oldText === 'string' && typeof e.newText === 'string') };
  }
  return { target: JSON.stringify(args, null, 2) };
}

export const PAGE_SIZE = 4096;
const hidden = /[\p{Cf}\p{Cs}\p{Zl}\p{Zp}\u0000-\u0009\u000b-\u001f\u007f-\u009f\u00a0\u2800\ufe00-\ufe0f]/u;
const escapeText = new RegExp(hidden.source + '|\\\\', 'gu');

// Compute the two boundaries needed by the current page. A boundary inside
// a surrogate pair belongs just after it, for both adjacent pages.
export function reviewPage(source, page = 0) {
  const pages = Math.ceil(source.length / PAGE_SIZE) || 1;
  const index = Math.max(0, Math.min(page, pages - 1));
  const edge = n => {
    const i = n * PAGE_SIZE;
    return i && source.codePointAt(i - 1) > 0xffff ? i + 1 : i;
  };
  const raw = source.slice(edge(index), edge(index + 1));
  const escaped = hidden.test(raw);
  const text = escaped ? raw.replace(escapeText, c => c === '\\' ? '\\\\' : '\\u{' + c.codePointAt(0).toString(16) + '}') : raw;
  return { text, index, pages, escaped };
}

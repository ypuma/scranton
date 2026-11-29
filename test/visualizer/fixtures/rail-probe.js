// The run rail as its tests read it: the old element ids answered from run-rail.js's and undo-panel.js's snapshots
// (the rail, its drawer, the live line, the outcome with the undo, the access list, the agents with their live
// blocks, usage and the board), anything else from the page's fake DOM, which also answers the chat header's ids.
// Rows are kept per agent, as the older rail kept its nodes. The island draws the same (src/rail/rail.jsx);
// rail-island.test.js checks it.
import { railAgents, RAIL_AGENTS_SHOWN } from '../../../visualizer/public/js/run-rail.js';
import { tailIsLong } from '../../../visualizer/public/js/agent-live.js';
import { STATUS_GLYPH } from '../../../visualizer/public/js/pipeline.js';

const FILE_WORD = { read: 'read', write: 'wrote', edit: 'edited' };

function node(fields) {
  const base = {
    hidden: false, textContent: '', title: '', disabled: false, dataset: {}, children: [], attrs: new Map(), className: '',
    getAttribute(k) { return this.attrs.get(k) ?? null; },
    setAttribute(k, v) { this.attrs.set(k, String(v)); },
    focus() { globalThis.document.activeElement = this; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  // descriptors, never a spread: a spread would read each getter once and freeze it
  return Object.defineProperties(base, Object.getOwnPropertyDescriptors(fields));
}

export function railProbe({ rail, undo = null }, page$) {
  const s = () => rail.snapshot();
  const v = () => s().view;
  const u = () => undo?.snapshot() ?? { shown: false, changed: [], stuck: [], blocked: [], warnings: [] };
  const cache = new Map();
  let all = false;
  let epoch = s().epoch;
  const open = new Set();
  const rows = new Map();
  const fresh = () => {
    if (s().epoch === epoch) return;
    epoch = s().epoch;
    all = false;
    open.clear();
    rows.clear();
  };
  const agentOf = (id) => v()?.agents.find((a) => a.id === id) ?? null;

  function row(id) {
    if (rows.has(id)) return rows.get(id);
    const a = () => agentOf(id) ?? {};
    const t = () => a().text;
    const long = () => tailIsLong(t());
    const live = node({
      className: 'live', get hidden() { return !t() && !a().note && !(a().files ?? []).length; },
      get dataset() { return { kind: t()?.kind }; },
    });
    const parts = {
      '.act-name': node({ className: 'act-name', get textContent() { return a().name ?? ''; }, get title() { return [a().name, a().about].filter(Boolean).join(': '); } }),
      '.act-role': node({ className: 'act-role', get textContent() { return a().role ?? ''; }, get title() { return a().role ?? ''; } }),
      '.act-status': node({ className: 'act-status', get textContent() { return a().status ?? ''; } }),
      '.act-glyph': node({ className: 'act-glyph', get textContent() { return STATUS_GLYPH[a().status] ?? (a().status === 'rejected' ? STATUS_GLYPH.cancelled : '○'); } }),
      '.act-line': node({ className: 'act-line', get textContent() { return a().line ?? ''; }, get title() { return a().line ?? ''; } }),
      '.live': live,
      '.live-text': node({ className: 'live-text', get textContent() { return t() ? `${t().cut ? '... ' : ''}${t().body}` : ''; } }),
      '.live-body': node({ className: 'live-body mono', get hidden() { return !t(); }, getAttribute: (k) => (k === 'aria-live' ? 'off' : null) }),
      '.live-label': node({ className: 'live-label', get hidden() { return !t(); }, get textContent() { return t()?.label ?? ''; } }),
      '.live-note': node({ className: 'live-note', get hidden() { return !a().note; }, get textContent() { return a().note ?? ''; } }),
      '.live-files': node({
        className: 'live-files', get hidden() { return !(a().files ?? []).length; },
        get children() { return (a().files ?? []).map((f) => node({ textContent: `${FILE_WORD[f.kind] ?? f.kind}${f.path}` })); },
      }),
      '.live-more': node({
        className: 'msg-more live-more', get hidden() { return !long(); },
        get textContent() { return open.has(id) ? 'Show less' : `Show all of the ${t()?.label.toLowerCase()}`; },
        getAttribute: (k) => (k === 'aria-expanded' ? String(open.has(id)) : null),
        click() { if (open.has(id)) open.delete(id); else open.add(id); },
      }),
    };
    const li = node({
      className: 'act', get dataset() { return { status: a().status, live: String(Boolean(a().live)), ...(a().gate ? { gate: a().gate } : {}) }; },
      querySelector: (sel) => parts[sel] ?? null,
      querySelectorAll: (sel) => (parts[sel] ? [parts[sel]] : []),
    });
    Object.defineProperty(live, 'hasAttribute', { value: (k) => (k === 'data-open' ? long() && open.has(id) : false) });
    rows.set(id, li);
    return li;
  }
  const shownRows = () => {
    fresh();
    if (!v()) return [];
    return railAgents(v().agents, all).shown.map((a) => row(a.id));
  };
  const text = (get, hidden = () => false, more = {}) => Object.defineProperties(node({ get textContent() { return get() ?? ''; }, get hidden() { return hidden(); } }),
    Object.getOwnPropertyDescriptors(more));
  // one item per file: its path, then the server's reason, each only text
  const files = (get) => node({ get hidden() { return !get().length; }, get children() { return get().map((c) => node({ textContent: `${c.path} ${c.reason}`, children: [node({ textContent: c.path }), node({ textContent: c.reason })] })); } });
  const usageBox = node({ className: 'usage' });
  const els = {
    'run-rail': () => node({ get hidden() { return s().mode !== 'open'; } }),
    'rail-dialog': () => node({ get open() { return s().mode === 'overlay'; }, close: () => rail.closeOverlay() }),
    'rail-dialog-body': () => node({}),
    'rail-dialog-close': () => node({ click: () => rail.closeOverlay() }),
    // the content is in the drawer while it is open, in the column otherwise
    'rail-body': () => node({ get parentNode() { return s().mode === 'overlay' ? $('rail-dialog-body') : $('run-rail'); } }),
    'rail-close': () => node({ click: () => rail.close() }),
    'rail-status': () => node({ get textContent() { return s().status; }, get title() { return s().status; } }),
    'run-live-line': () => node({ get hidden() { return !s().liveLine; }, click: () => rail.openFromLine() }),
    'run-live-text': () => text(() => s().liveLine),
    'rail-agents': () => node({
      get children() { return shownRows(); },
      querySelectorAll(sel) {
        if (sel === '.act') return shownRows();
        return shownRows().flatMap((r) => r.querySelectorAll(sel));
      },
    }),
    'rail-agents-title': () => text(() => s().agentsTitle),
    'rail-agents-aside': () => text(() => s().agentsAside),
    'rail-agents-empty': () => node({ get hidden() { return Boolean(v()?.agents.length); } }),
    'rail-agents-more': () => node({
      get hidden() { const n = v()?.agents.length ?? 0; return !(railAgents(v()?.agents ?? [], all).hidden > 0 || (all && n > RAIL_AGENTS_SHOWN)); },
      get textContent() { return all ? 'Show fewer' : `Show all ${v()?.agents.length ?? 0} agents`; },
      getAttribute: (k) => (k === 'aria-expanded' ? String(all) : null),
      click() { all = !all; },
    }),
    'rail-live-note': () => text(() => (s().liveOff ? s().liveNote : ''), () => !s().liveOff),
    'rail-usage': () => node({ get children() { return v() ? [usageBox] : []; }, get dataset() { return { chart: v()?.live ? 'open' : 'closed' }; } }),
    'rail-outcome': () => node({ get hidden() { return !v()?.outcome; } }),
    'rail-outcome-result': () => text(() => v()?.outcome?.label, () => false, { get dataset() { return { tone: v()?.outcome?.tone ?? '' }; } }),
    'rail-outcome-cost': () => text(() => s().cost),
    'rail-outcome-files': () => node({ get hidden() { return !s().files; } }),
    'rail-outcome-files-text': () => text(() => (s().files ? `${s().files.text}${s().files.folder}${s().files.mark}` : '')),
    'rail-outcome-changes': () => node({ get hidden() { return !s().canOpenChanges; }, click: () => rail.openChanges() }),
    'rail-access': () => node({ get hidden() { return !v()?.access; } }),
    'rail-access-aside': () => text(() => v()?.access?.label),
    'rail-access-list': () => node({
      get children() {
        return (v()?.access?.entries ?? []).map((x) => node({
          className: 'access-item', textContent: `${x.path}${x.line}${x.quote ?? ''}`, dataset: { status: x.status, ...(x.protected ? { protected: x.protected } : {}) },
          querySelector: (sel) => (sel === '.access-path' ? node({ textContent: x.path, title: x.path }) : sel === '.access-line' ? node({ textContent: x.line }) : sel === '.access-quote' && x.quote ? node({ textContent: x.quote }) : null),
        }));
      },
    }),
    'rail-writes-title': () => text(() => (v()?.access?.writeCount ? `${v().access.writeCount === 1 ? '1 file' : `${v().access.writeCount} files`} written outside the project, not covered by undo` : ''), () => !v()?.access?.writeCount),
    'rail-writes': () => node({ get hidden() { return !v()?.access?.writeCount; }, get children() { return (v()?.access?.writes ?? []).map((p) => node({ textContent: p, title: p })); } }),
    'rail-board-summary': () => text(() => s().board?.summary),
    'rail-board-notice': () => text(() => s().board?.notice, () => !s().board?.notice, { get dataset() { return { loud: String(Boolean(s().board?.loud)) }; } }),
    'rail-board': () => node({ click: () => rail.openBoard() }),
    // the outcome's undo
    'rail-undo': () => node({ get hidden() { return !u().shown; } }),
    'rail-undo-done': () => text(() => u().said, () => !u().said),
    'rail-undo-run': () => node({
      get hidden() { return !u().offer; }, get disabled() { return Boolean(u().disabled); }, get textContent() { return u().label ?? ''; },
      click: () => (u().offer && !u().disabled ? undo.undo() : undefined),
    }),
    'rail-undo-result': () => text(() => u().result, () => !u().result),
    'rail-undo-conflicts': () => files(() => u().changed ?? []),
    'rail-undo-stuck-text': () => text(() => u().stuckText, () => !u().stuckText),
    'rail-undo-stuck': () => files(() => u().stuck ?? []),
    'rail-undo-blocked-text': () => text(() => u().blockedText, () => !u().blockedText),
    'rail-undo-blocked': () => files(() => u().blocked ?? []),
    'rail-undo-warnings': () => node({ get hidden() { return !(u().warnings ?? []).length; }, get children() { return (u().warnings ?? []).map((w) => node({ textContent: w })); } }),
    'rail-undo-force': () => node({
      get hidden() { return !u().force; }, get disabled() { return Boolean(u().disabled); }, get textContent() { return u().forceLabel ?? ''; },
      click: () => (u().force && !u().disabled ? undo.force() : undefined),
    }),
  };
  function $(id) {
    if (cache.has(id)) return cache.get(id);
    if (!els[id]) return page$(id);
    const n = els[id]();
    n.id = id;
    cache.set(id, n);
    return n;
  }
  const follow = (store) => {
    let seen = store.snapshot().focus?.seq ?? 0;
    store.subscribe(() => {
      const f = store.snapshot().focus;
      if (!f || f.seq === seen) return;
      seen = f.seq;
      if (f.to) $(f.to)?.focus?.();
    });
  };
  follow(rail);
  if (undo) follow(undo);
  return $;
}

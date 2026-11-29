// The dashboard's run line, alert and inboxes as their tests read them: the old element ids answered from
// dashboard.js's snapshot, anything else from the page's fake DOM. The island draws the same
// (visualizer/src/dashboard/dashboard.jsx); dashboard-island.test.js checks it.
function node(fields) {
  const base = {
    hidden: false, textContent: '', title: '', dataset: {}, children: [], attrs: {},
    getAttribute(k) { return this.attrs[k] ?? null; },
    querySelector() { return null; },
  };
  // descriptors, never a spread: a spread would read each getter once and freeze it
  return Object.defineProperties(base, Object.getOwnPropertyDescriptors(fields));
}

export function dashboardProbe(dashboard, page$) {
  const s = () => dashboard.snapshot();
  const f = () => s()?.figs;
  const a = () => s()?.alert;
  const text = (get, more = {}) => Object.defineProperties(node({ get textContent() { return get() ?? ''; } }), Object.getOwnPropertyDescriptors(more));
  const segs = (get) => node({ get children() { return (get() ?? []).map((fill) => node({ dataset: { fill } })); } });
  const els = {
    runline: () => node({ get hidden() { return Boolean(s()?.hidden); }, get dataset() { return { run: String(Boolean(s()?.run)) }; } }),
    'run-status': () => node({
      get dataset() { return { status: s()?.pill.status, tone: s()?.pill.tone }; }, get title() { return s()?.pill.title ?? ''; },
      querySelector: (sel) => (sel === '.pill-glyph' ? text(() => s()?.pill.glyph) : sel === '.pill-text' ? text(() => s()?.pill.label) : null),
    }),
    elapsed: () => text(() => s()?.elapsed),
    conn: () => node({ get dataset() { return { mode: s()?.conn.mode }; }, get title() { return s()?.conn.title ?? ''; } }),
    'conn-label': () => text(() => s()?.conn.label),
    'kpi-milestones': () => text(() => f()?.milestones.value),
    'kpi-milestones-sub': () => text(() => f()?.milestones.sub),
    'kpi-milestone-bar': () => segs(() => f()?.milestones.bar),
    'kpi-current-fig': () => node({ get hidden() { return !f()?.current.shown; } }),
    'kpi-current': () => text(() => f()?.current.value, { get title() { return f()?.current.title ?? ''; } }),
    'kpi-current-sub': () => text(() => f()?.current.sub),
    'kpi-breaker-tile': () => node({ get dataset() { return { critical: String(Boolean(f()?.breaker.critical)), progress: String(Boolean(f()?.breaker.progress)) }; } }),
    'kpi-breaker-label': () => text(() => f()?.breaker.label),
    'kpi-breaker': () => text(() => f()?.breaker.value),
    'kpi-breaker-meter': () => segs(() => f()?.breaker.meter),
    'kpi-breaker-sub': () => text(() => f()?.breaker.sub),
    'kpi-breaker-reason': () => text(() => f()?.breaker.reason, { get hidden() { return !f()?.breaker.reason; }, get title() { return f()?.breaker.reason ?? ''; } }),
    'kpi-tokens': () => text(() => f()?.tokens.text),
    'kpi-tokens-sub': () => text(() => f()?.tokens.sub),
    'kpi-cost': () => text(() => f()?.cost.text),
    'kpi-cost-sub': () => text(() => f()?.cost.sub),
    'kpi-duration': () => text(() => s()?.elapsed),
    'kpi-duration-sub': () => text(() => f()?.durationSub),
    'run-workflow': () => text(() => f()?.workflow, { get title() { return f()?.workflowTitle ?? ''; } }),
    'run-request': () => text(() => s()?.request),
    'run-id': () => text(() => s()?.runId, { get title() { return s()?.runTitle ?? ''; } }),
    'run-more': () => node({ get hidden() { return !s()?.more; } }),
    'run-more-toggle': () => node({ getAttribute: (k) => (k === 'aria-expanded' ? String(Boolean(s()?.more)) : null), click: () => dashboard.toggleMore() }),
    alert: () => node({ get hidden() { return !a(); }, get dataset() { return { tone: a()?.tone, kind: a()?.kind }; }, getAttribute: (k) => (k === 'role' ? a()?.role ?? null : null) }),
    'alert-title': () => text(() => a()?.title),
    'alert-detail': () => text(() => a()?.detail, { get title() { return a()?.detail ?? ''; } }),
    inboxes: () => node({ get hidden() { return !(s()?.mail.length); } }),
    'inbox-count': () => text(() => String(s()?.mail.length ?? 0)),
    mailboxes: () => node({
      get children() {
        return (s()?.mail ?? []).map((m) => {
          const parts = {
            '.mb-to': node({ textContent: m.to, title: m.toTitle }), '.mb-time': node({ textContent: m.time, title: m.timeTitle }),
            '.mb-unread': node({ textContent: m.read ? '' : '●' }), '.mb-kind': node({ textContent: m.kindLabel, dataset: { kind: m.kind } }),
            '.mb-meta': node({ textContent: `${m.kindLabel}${m.meta}` }), '.mb-summary': node({ textContent: m.summary, title: m.summary }),
          };
          return node({ className: 'mailbox', dataset: { read: String(m.read) }, textContent: `${parts['.mb-unread'].textContent}${m.to}${m.time}${parts['.mb-meta'].textContent}${m.summary}`, querySelector: (sel) => parts[sel] ?? null });
        });
      },
    }),
  };
  const cache = new Map();
  return (id) => {
    if (!els[id]) return page$(id);
    if (!cache.has(id)) {
      const n = els[id]();
      n.id = id;
      cache.set(id, n);
    }
    return cache.get(id);
  };
}

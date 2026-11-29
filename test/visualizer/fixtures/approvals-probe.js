// The approval cards as their tests read them: #approvals and #approvals-list answered from approval-panel.js's
// snapshot, each card a node per call (the same node while the call waits) whose parts carry the class names the
// older cards had. The island draws the same snapshot (src/approvals/approvals.jsx); approvals-island.test.js checks it.
function part(className, fields = {}) {
  const base = { className, tagName: 'SPAN', textContent: '', hidden: false, disabled: false, dataset: {}, children: [], attrs: new Map() };
  // descriptors, never a spread: a spread would read each getter once and freeze it
  Object.defineProperties(base, Object.getOwnPropertyDescriptors({
    getAttribute(k) { return this.attrs.get(k) ?? null; },
    focus() { globalThis.document.activeElement = this; },
  }));
  return Object.defineProperties(base, Object.getOwnPropertyDescriptors(fields));
}

export function approvalsProbe(panel, page$) {
  const nodes = new Map();
  const cardOf = (key) => panel.snapshot().cards.find((c) => c.key === key);
  function make(key) {
    const c = () => cardOf(key) ?? {};
    const x = () => c().access ?? null;
    const button = (verdict, label, shown, primary) => part('', {
      tagName: 'BUTTON', textContent: label, dataset: { verdict },
      get className() { return primary() ? 'btn btn-primary' : 'btn'; },
      get hidden() { return !shown(); },
      get disabled() { return Boolean(c().disabled); },
      click() { if (shown() && !c().disabled) return panel.decide(key, verdict); },
    });
    const buttons = [
      button('approve', 'Approve', () => !x(), () => true),
      button('read', 'Allow read', () => Boolean(x()), () => x()?.mode === 'read'),
      button('write', 'Allow write', () => Boolean(x()?.write), () => x()?.mode === 'write'),
      button('deny', 'Deny', () => true, () => false),
    ];
    const actions = part('hitl-actions', { get hidden() { return Boolean(c().done); }, children: buttons, getAttribute: (k) => (k === 'aria-label' ? c().actionsLabel : null) });
    const warnings = part('approval-warnings', {
      get hidden() { return !x()?.warnings.length; },
      get children() { return (x()?.warnings ?? []).map((w) => part('approval-warn', { textContent: w })); },
    });
    const text = (cls, get, hidden = () => false) => part(cls, { get textContent() { return get() ?? ''; }, get hidden() { return hidden(); } });
    const parts = [
      text('approval-badge', () => c().badge), text('approval-who', () => c().who), text('hitl-meta approval-left', () => c().left),
      text('approval-title', () => c().title), text('field-label approval-label', () => c().label), text('approval-args mono', () => c().args),
      text('approval-asked', () => x()?.asked, () => !x()?.asked), text('field-label approval-label', () => 'Reason', () => !x()),
      text('approval-reason', () => x()?.reason, () => !x()), warnings, actions,
      part('hitl-status approval-status', { get textContent() { return c().status?.text ?? ''; }, get dataset() { return { tone: c().status?.tone ?? '' }; } }),
    ];
    return part('approval-card', {
      tagName: 'LI',
      get dataset() { return { key, late: String(Boolean(c().late)), tool: x() ? 'access' : '', protected: x()?.protected ?? '' }; },
      children: parts,
      querySelector(sel) {
        const v = /data-verdict="([a-z]+)"/.exec(sel);
        if (v) return buttons.find((b) => b.dataset.verdict === v[1]) ?? null;
        if (sel === '.hitl-actions') return actions;
        return null;
      },
      contains: (n) => n === this || parts.includes(n) || buttons.includes(n),
    });
  }
  const card = (key) => {
    if (!nodes.has(key)) nodes.set(key, make(key));
    return nodes.get(key);
  };
  const els = {
    approvals: part('approvals', { get hidden() { return panel.snapshot().cards.length === 0; } }),
    'approvals-list': part('approval-list', { get children() { return panel.snapshot().cards.map((c) => card(c.key)); } }),
  };
  // focus as the island moves it: the first answer button of the card the store names
  let seen = panel.snapshot().focus.seq;
  panel.subscribe(() => {
    const f = panel.snapshot().focus;
    if (f.seq === seen) return;
    seen = f.seq;
    if (f.to) card(f.to).children.find((n) => n.className === 'hitl-actions').children.find((b) => !b.hidden)?.focus();
  });
  return (id) => els[id] ?? page$(id);
}

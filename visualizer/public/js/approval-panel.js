// Tool calls waiting for a human (approvals.js): one card per pending call, docked under the answer panel. The list
// is read about once a second while a run of the chat on screen is going; Approve and Deny post the verdict once per
// call. Every answer is checked against the chat it was asked for, so a late one paints nothing into another chat.
// The cards are an island (visualizer/src/approvals/) drawn from the snapshot this keeps; model text is only text.
import { CLIENT_HEADERS, CONTROL_HEADERS, NOTIFY_MAX_AGE_MS } from './control.js';
import {
  APPROVALS_POLL_MS, APPROVALS_RETRY_MS, BADGE, parseApprovals, callView, whoText, secondsLeft, countdownText, askedText,
  buildVerdict, decisionWarning, verdictText, verdictError,
} from './approvals.js';
import { isAccess, accessCard } from './access.js';
import { reviewRequest } from './approval-review.js';

// url(): the chat's approvals route, or null. wanted(): a run of the chat on screen is going and can be answered.
// getState(): the reducer state, for agent names. announce(text): the page's polite announcer.
export function createApprovals({
  url, wanted, onPending, getState = () => null, announce = () => {}, onChange = () => {},
  fetch: ask = (...a) => globalThis.fetch(...a), timers = globalThis, now = Date.now,
}) {
  const listeners = new Set();
  let snap = { cards: [], notices: [], focus: { to: null, seq: 0 } };
  let gen = 0;
  let opened = now();
  let timer = 0;
  let inflight = false;
  // the address that answered 404: a server without approvals
  let off = null;
  let items = [];
  let source = null;
  // key -> the verdict on its way, the verdict the server took, or why it did not
  const sending = new Map();
  const answered = new Map();
  // Preserve the rare ambiguous or conflicting reply after its card disappears.
  const notices = new Map();
  const errors = new Map();
  const asked = new Set();
  // the cards on screen last time, to tell when the one holding the focus went away
  let shownKeys = [];

  const due = () => {
    const at = url();
    return Boolean(at) && at !== off && wanted();
  };

  async function get(at) {
    try {
      const r = await ask(at, { cache: 'no-store', headers: CLIENT_HEADERS });
      let data = null;
      try { data = await r.json(); } catch { /* empty or non-JSON body */ }
      return { ok: r.ok, status: r.status, data };
    } catch {
      return { ok: false, status: 0, data: null };
    }
  }

  async function post(at, body) {
    try {
      const r = await ask(at, { method: 'POST', cache: 'no-store', headers: CONTROL_HEADERS, body: JSON.stringify(body) });
      let data = null;
      try { data = await r.json(); } catch { /* empty or non-JSON body */ }
      return { ok: r.ok, status: r.status, data };
    } catch {
      return { ok: false, status: 0, data: null };
    }
  }

  // A fresh poll may include requests already waiting when this chat opened. The
  // dispatcher records the effective timeout, even when the agent deadline wins.
  function alertPending(fresh) {
    if (!onPending) return;
    const time = now();
    const keys = new Set();
    for (const a of fresh) {
      if (!a.timeoutSeconds || !a.deadline || !a.runId) continue;
      const end = Date.parse(a.deadline);
      const start = end - Math.round(a.timeoutSeconds * 1000);
      if (start >= opened && start <= time && time - start <= NOTIFY_MAX_AGE_MS && time < end) keys.add(a.key);
    }
    if (!keys.size) return;
    const mine = gen;
    onPending(runId => mine === gen && source === url() && due() && items.some(a =>
      a.runId === runId && keys.has(a.key) && Date.parse(a.deadline) > now() &&
      !sending.has(a.key) && !answered.has(a.key) && !notices.has(a.key)));
  }

  function adopt(next) {
    const keys = new Set(next.map((a) => a.key));
    for (const m of [answered, errors]) for (const k of [...m.keys()]) if (!keys.has(k)) m.delete(k);
    const fresh = next.filter((a) => !asked.has(a.key));
    for (const a of fresh) asked.add(a.key);
    items = next;
    alertPending(fresh);
    if (fresh.length) announce(fresh.map((a) => askedText(a, getState())).join(' '));
  }

  async function poll() {
    const at = url();
    const mine = gen;
    let wait = APPROVALS_POLL_MS;
    inflight = true;
    const r = await get(at);
    if (mine !== gen) return;
    inflight = false;
    if (url() !== at || !wanted()) {
      items = [];
    } else if (r.status === 404) {
      off = at;
      items = [];
    } else {
      const list = r.ok ? parseApprovals(r.data) : null;
      // a failed reading keeps the cards: the calls are still waiting as far as anyone knows
      if (list) {
        source = at;
        adopt(list);
      }
      else wait = APPROVALS_RETRY_MS;
    }
    render();
    timer = timers.setTimeout(() => {
      timer = 0;
      sync();
    }, wait);
  }

  function sync() {
    if (!due()) {
      timers.clearTimeout(timer);
      timer = 0;
      if (items.length && !inflight) {
        items = [];
        render();
      }
      return;
    }
    if (!timer && !inflight) poll();
  }

  // read again now, e.g. after a verdict
  function refresh() {
    if (inflight || !due()) return;
    timers.clearTimeout(timer);
    timer = 0;
    poll();
  }

  // verdict: 'approve' | 'deny', or the grant of a request_access: 'read' | 'write'
  async function decide(key, verdict) {
    if (sending.has(key) || answered.has(key) || notices.has(key)) return;
    const a = items.find((x) => x.key === key);
    const at = url();
    if (!a || !at || at !== source || !due() || secondsLeft(a, now()) === 0) return;
    const allowed = isAccess(a) ? accessCard(a, getState()).grants : ['approve'];
    if (verdict !== 'deny' && !allowed.includes(verdict)) return;
    const approved = verdict !== 'deny';
    const body = buildVerdict(a, approved, isAccess(a) ? verdict : null).body;
    const said = body.grant ?? approved;
    const mine = gen;
    sending.set(key, said);
    errors.delete(key);
    render();
    const r = await post(at, body);
    if (mine !== gen) return;
    sending.delete(key);
    const warning = decisionWarning(r);
    if (r.ok || warning) {
      const text = warning || verdictText(said);
      if (warning) notices.set(key, { key, text, label: whoText(a, getState()) + ' · ' + callView(a).title });
      answered.set(key, text);
      announce(text);
    } else {
      errors.set(key, verdictError(r.status, r.data));
      announce(errors.get(key));
    }
    render();
    refresh();
  }

  // one card as the island draws it: who asks and how long is left, what the call does, a request_access card's
  // reason, warnings and grants, and the state of the answer
  function view(a) {
    const v = callView(a);
    const t = now();
    const position = /^tool:(\d+):(\d+)(?::mcp:(\d+))?$/.exec(a.step);
    const x = isAccess(a) ? accessCard(a, getState()) : null;
    const busy = sending.has(a.key);
    const done = answered.has(a.key) || notices.has(a.key);
    const late = secondsLeft(a, t) === 0;
    const warning = notices.get(a.key)?.text;
    const err = errors.get(a.key);
    return {
      key: a.key, badge: BADGE, who: whoText(a, getState()), left: countdownText(a, t), late,
      title: v.title, label: v.label, args: x ? x.path : v.text,
      review: reviewRequest(a, v, x), step: a.step,
      ...(a.mcp && { mcp: true, priorUnknown: a.mcp.priorUnknown === true }),
      position: position?.[3] ? `Code Mode · Call ${Number(position[3]) + 1}` : position ? `Turn ${Number(position[1]) + 1} · Tool ${Number(position[2]) + 1}` : '',
      access: x && { protected: x.protected ?? '', mode: x.mode, write: x.grants.includes('write'), asked: x.asked ? `Asked for as ${x.asked}` : '', reason: x.reason, warnings: x.warnings },
      actionsLabel: `Your answer: ${v.title}`, done, disabled: busy || late,
      status: { text: busy ? 'Sending your answer...' : warning ?? answered.get(a.key) ?? err ?? '', tone: busy ? 'busy' : warning || err ? 'error' : '' },
    };
  }

  function render() {
    const keys = items.map((a) => a.key);
    // the call answered went away: the next one waiting takes the focus, so a keyboard user is not left nowhere
    const holder = document.activeElement?.closest?.('[data-approval]')?.dataset.approval;
    const lostFocus = Boolean(holder) && shownKeys.includes(holder) && !keys.includes(holder);
    const remaining = [...notices.values()].filter(item => !keys.includes(item.key));
    const changed = Boolean(shownKeys.length || snap.notices.length) !== Boolean(keys.length || remaining.length);
    shownKeys = keys;
    const focus = lostFocus && items.length ? { to: items[0].key, seq: snap.focus.seq + 1 } : snap.focus;
    snap = { cards: items.map(view), notices: remaining, focus };
    for (const fn of listeners) fn();
    if (changed) onChange();
  }

  return {
    sync,
    refresh,
    // the cards for their island, and the verdicts it hands back
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    decide,
    dismiss(key) { if (notices.delete(key)) render(); },
    // the calls on screen, for the page and its tests
    items: () => [...items],
    // another chat on screen: nothing of the previous one is kept, and an answer still on its way paints nothing
    reset() {
      gen += 1;
      opened = now();
      timers.clearTimeout(timer);
      timer = 0;
      inflight = false;
      off = null;
      source = null;
      items = [];
      sending.clear();
      answered.clear();
      notices.clear();
      errors.clear();
      asked.clear();
      render();
    },
  };
}

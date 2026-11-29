// Tool calls waiting for a human (approvals.js): one card per pending call, docked under the answer panel. The list
// is read about once a second while a run of the chat on screen is going; Approve and Deny post the verdict once per
// call. Every answer is checked against the chat it was asked for, so a late one paints nothing into another chat.
// The cards are an island (visualizer/src/approvals/) drawn from the snapshot this keeps; model text is only text.
import { CLIENT_HEADERS, CONTROL_HEADERS } from './control.js';
import {
  APPROVALS_POLL_MS, APPROVALS_RETRY_MS, BADGE, parseApprovals, callView, whoText, secondsLeft, countdownText, askedText,
  buildVerdict, verdictText, verdictError,
} from './approvals.js';
import { isAccess, accessCard } from './access.js';

// url(): the chat's approvals route, or null. wanted(): a run of the chat on screen is going and can be answered.
// getState(): the reducer state, for agent names. announce(text): the page's polite announcer.
export function createApprovals({
  url, wanted, getState = () => null, announce = () => {}, onChange = () => {},
  fetch: ask = (...a) => globalThis.fetch(...a), timers = globalThis, now = Date.now,
}) {
  const listeners = new Set();
  let snap = { cards: [], focus: { to: null, seq: 0 } };
  let gen = 0;
  let timer = 0;
  let inflight = false;
  // the address that answered 404: a server without approvals
  let off = null;
  let items = [];
  // key -> the nodes of its card
  const cards = new Map();
  // key -> the verdict on its way, the verdict the server took, or why it did not
  const sending = new Map();
  const answered = new Map();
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

  function adopt(next) {
    const keys = new Set(next.map((a) => a.key));
    for (const m of [answered, errors]) for (const k of [...m.keys()]) if (!keys.has(k)) m.delete(k);
    const fresh = next.filter((a) => !asked.has(a.key));
    for (const a of fresh) asked.add(a.key);
    items = next;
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
    if (r.status === 404) {
      off = at;
      items = [];
    } else {
      const list = r.ok ? parseApprovals(r.data) : null;
      // a failed reading keeps the cards: the calls are still waiting as far as anyone knows
      if (list) adopt(list);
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
    if (sending.has(key) || answered.has(key)) return;
    const a = items.find((x) => x.key === key);
    const at = url();
    if (!a || !at || secondsLeft(a, now()) === 0) return;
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
    if (r.ok) {
      answered.set(key, said);
      announce(verdictText(said));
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
    const x = isAccess(a) ? accessCard(a, getState()) : null;
    const busy = sending.has(a.key);
    const done = answered.has(a.key);
    const late = secondsLeft(a, t) === 0;
    const err = errors.get(a.key);
    return {
      key: a.key, badge: BADGE, who: whoText(a, getState()), left: countdownText(a, t), late,
      title: v.title, label: v.label, args: x ? x.path : v.text,
      access: x && { protected: x.protected ?? '', mode: x.mode, write: x.grants.includes('write'), asked: x.asked ? `Asked for as ${x.asked}` : '', reason: x.reason, warnings: x.warnings },
      actionsLabel: `Your answer: ${v.title}`, done, disabled: busy || late,
      status: { text: busy ? 'Sending your answer...' : done ? verdictText(answered.get(a.key)) : err ?? '', tone: busy ? 'busy' : err && !done ? 'error' : '' },
    };
  }

  function render() {
    const keys = items.map((a) => a.key);
    // the call answered went away: the next one waiting takes the focus, so a keyboard user is not left nowhere
    const holder = document.activeElement?.closest?.('[data-approval]')?.dataset.approval;
    const lostFocus = Boolean(holder) && shownKeys.includes(holder) && !keys.includes(holder);
    const changed = (shownKeys.length > 0) !== (keys.length > 0);
    shownKeys = keys;
    const focus = lostFocus && items.length ? { to: items[0].key, seq: snap.focus.seq + 1 } : snap.focus;
    snap = { cards: items.map(view), focus };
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
    // the calls on screen, for the page and its tests
    items: () => [...items],
    // another chat on screen: nothing of the previous one is kept, and an answer still on its way paints nothing
    reset() {
      gen += 1;
      timers.clearTimeout(timer);
      timer = 0;
      inflight = false;
      off = null;
      items = [];
      sending.clear();
      answered.clear();
      errors.clear();
      asked.clear();
      render();
    },
  };
}

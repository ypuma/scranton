// Messaging a running agent instance (POST .../chat): who can get a message, the checks before one is sent, the
// outbox of what the server queued and the news about its delivery. One session per page; every composer (the
// Messages tab, the Chat view) is a mount of it, so the two cannot disagree about a rule or a delivery state.
// A sent message stays "queued" until the event stream says otherwise; nothing here marks it delivered.
import {
  CHAT_MAX, OUTBOX_STALE_MS, chatRecipients, buildChatRequest, transcript, pruneOutbox, outboxStale, deliveryNews, composerBlock,
} from './chat.js';
import { ownerKey } from './control.js';
import { postJson } from './control-panel.js';
import { scopedUrl } from './scope.js';
import { shortcut } from './platform.js';
import { theName } from './state.js';

// onChange(): something a composer did changed what the page shows (a send, a queued message going stale).
export function createSteering({ getState, getControl, refresh, url = (suffix) => scopedUrl(null, suffix), onChange = () => {} }) {
  const mounts = [];
  const mine = new Set();
  let deliveries = new Map();
  let outbox = [];
  let sending = false;
  let recipients = [];
  let blocked = 'No run is in progress.';
  let enabled = false;
  let alive = false;
  let staleTimer = 0;
  // bumped by reset(): an answer to a message sent from the previous chat is dropped
  let gen = 0, owner = '';
  // what an instance is called in a sentence: "the Developer (m1)", a custom agent by its name
  const called = (id) => theName(id, getState());

  // Called on every render: who can be messaged now, each composer, then the outbox and the delivery news.
  // -> the transcript of the run on screen (state.chat plus what the stream has not echoed yet)
  function update(now = Date.now()) {
    const s = getState();
    const snap = getControl() ?? { control: null, mode: 'connecting', gates: { on: false, alive: false }, gone: false };
    const { control, mode, gates, gone } = snap;
    const nextOwner = ownerKey(control?.run);
    // Instance names repeat. Keep delivery evidence while the journal drains,
    // but never carry drafts or late responses into the next owner's run.
    if (nextOwner && owner && owner !== nextOwner) reset();
    if (nextOwner) owner = nextOwner;
    enabled = Boolean(control?.enabled) && mode !== 'demo';
    alive = enabled && Boolean(gates.alive);
    const sameRun = Boolean(s?.runId) && control?.run?.runId === s.runId;
    recipients = enabled && gates.alive && sameRun ? chatRecipients(s, control) : [];
    blocked = composerBlock({ enabled: Boolean(control?.enabled), mode, alive: gates.alive, sameRun, recipients, gone });
    for (const m of mounts) m.render();

    outbox = pruneOutbox(outbox, s);
    const entries = transcript(s, outbox);
    const own = entries.filter((m) => mine.has(m.id));
    const next = new Map(own.map((m) => [m.id, m.delivery]));
    const news = deliveryNews(deliveries, next, own, called);
    deliveries = next;
    // news comes from the stream, so every composer says it: only the one on screen is seen and heard
    if (news) for (const m of mounts) m.status(news, /rejected|unknown/.test(news) ? 'error' : '');

    clearTimeout(staleTimer);
    const waiting = outbox.filter((o) => !outboxStale({ ...o, local: true }, now));
    if (waiting.length) staleTimer = setTimeout(onChange, Math.max(50, Math.min(...waiting.map((o) => o.sentAt + OUTBOX_STALE_MS - now)) + 50));
    return entries;
  }

  // One composer, without the DOM: a store its island draws (visualizer/src/chat/steer-composer.jsx).
  // shown({ enabled, alive }): whether the form is on screen (default: wherever this page may send at all).
  // unseen(): the status line is out of sight right now. onSent(): the server took a message of this composer.
  // ids: the element ids its island gives the form and its parts { form, to, text, count, send, block, status }.
  // -> { snapshot, subscribe, setText, setTo, submit, compose(id), seen(), render, status, reset }
  function mount({ ids, shown = (x) => x.enabled, unseen = () => false, onSent = () => {} } = {}) {
    const listeners = new Set();
    let to = '';
    let text = '';
    let line = { text: '', tone: '', unseen: false };
    let invalid = { to: false, text: false };
    let focus = { to: null, seq: 0 };
    let snap = null;
    const want = (field) => { focus = { to: field, seq: focus.seq + 1 }; };

    function compute() {
      return {
        ids, scope: gen, shown: shown({ enabled, alive }), enabled, off: Boolean(blocked),
        block: blocked || `${shortcut('Enter')} sends`,
        recipients: recipients.map((r) => ({ id: r.id, label: `${r.name ?? r.id} (${r.status})` })),
        to, toDisabled: !recipients.length || sending,
        text, count: `${text.length} / ${CHAT_MAX}`,
        sendDisabled: Boolean(blocked) || sending, sendLabel: sending ? 'Sending...' : 'Send',
        status: line, invalid, focus,
      };
    }
    function changed() {
      snap = compute();
      for (const fn of listeners) fn();
    }

    function status(t, tone = '') {
      // news that comes in while the line is out of sight shows until it is seen
      line = { text: t, tone, unseen: Boolean(t) && unseen() };
      changed();
    }

    function render() {
      // read-only dashboards get the transcript only
      if (enabled) {
        // the picked recipient stays while it is running; one that stopped is said, not silently swapped
        if (to && !recipients.some((r) => r.id === to)) {
          const prev = to;
          to = recipients[0]?.id ?? '';
          if (recipients.length && document.activeElement?.closest?.(`#${ids?.to}`)) status(`${called(prev)} is not running any more - pick another instance`, 'error');
        } else if (!to) to = recipients[0]?.id ?? '';
      }
      changed();
    }

    async function submit() {
      if (sending) return;
      const s = getState();
      const snapCtl = getControl();
      const live = snapCtl?.control?.run?.runId === s?.runId ? s.runId : null;
      const built = buildChatRequest({ to, text }, { runId: live, recipients, name: called });
      if (built.error) {
        if (built.field === 'to' || built.field === 'text') {
          invalid = { ...invalid, [built.field]: true };
          want(built.field);
        }
        status(built.error, 'error');
        return;
      }
      const at = gen, draft = text;
      sending = true;
      status(`Sending to ${called(built.body.to)}...`, 'busy');
      onChange();
      const r = await postJson(url('chat'), built.body, snapCtl.control.run.revision);
      if (at !== gen) return;
      sending = false;
      if (!r.ok) {
        want('text');
        status(r.error, 'error');
        if (r.status === 409 || r.status === 412) refresh?.();
        onChange();
        return;
      }
      const id = typeof r.data?.id === 'string' && r.data.id ? r.data.id : null;
      const delivery = ['queued', 'delivered', 'rejected', 'unknown'].includes(r.data?.delivery) ? r.data.delivery : 'queued';
      if (id) {
        mine.add(id);
        deliveries.set(id, delivery);
        outbox.push({ id, runId: built.body.runId, from: 'human', to: built.body.to, text: built.body.text, truncated: false,
          milestoneId: null, delivery, reason: null, ts: new Date().toISOString(), sentAt: Date.now() });
      }
      if (text === draft) {
        text = '';
        want('text');
      }
      status(delivery === 'queued'
        ? `Queued for ${called(built.body.to)}. It shows as delivered once the orchestrator hands it over.`
        : `Message to ${called(built.body.to)} ${delivery}`, delivery === 'rejected' ? 'error' : '');
      onChange();
      if (!text) onSent();
    }

    // another chat: its draft, recipient and status line must not carry over (instance ids repeat)
    function reset() {
      to = '';
      text = '';
      invalid = { to: false, text: false };
      line = { text: '', tone: '', unseen: false };
      changed();
    }

    snap = compute();
    const m = {
      snapshot: () => snap,
      subscribe(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      setText(v) {
        text = v;
        invalid = { ...invalid, text: false };
        changed();
      },
      setTo(v) {
        to = v;
        invalid = { ...invalid, to: false };
        changed();
      },
      submit,
      // a lane's Message button: this recipient, the message field focused
      compose(id) {
        to = id;
        invalid = { ...invalid, to: false };
        want('text');
        changed();
      },
      // the line was seen (its tab came on screen)
      seen() {
        if (!line.unseen) return;
        line = { ...line, unseen: false };
        changed();
      },
      render, status, reset,
    };
    mounts.push(m);
    return m;
  }

  function reset() {
    gen += 1;
    owner = '';
    clearTimeout(staleTimer);
    mine.clear();
    deliveries = new Map();
    outbox = [];
    sending = false;
    recipients = [];
    for (const m of mounts) m.reset();
  }

  return {
    mount, update, reset,
    blocked: () => blocked,
    recipients: () => recipients,
    canMessage: (id) => !blocked && recipients.some((r) => r.id === id),
    // what the stream has not echoed yet, for a transcript that shows it as queued
    pending: (now = Date.now()) => outbox.map((o) => ({ ...o, stale: outboxStale({ ...o, local: true }, now) })),
  };
}

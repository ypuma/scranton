// Messages panel: the transcript of chat_message / chat_delivery events and the human composer (POST /api/chat), as a
// store; the activity island (visualizer/src/activity-panel/) draws it and keeps the reader's place. The composer's
// rules and delivery states live in chat-steer.js, which the Chat view mounts as well.
import { CHAT_MAX, DELIVERY_LABEL, outboxStale } from './chat.js';
export { CHAT_MAX, DELIVERY_LABEL, outboxStale };
import { createSteering } from './chat-steer.js';
import { formatWhen, plural } from './format.js';
import { scopedUrl } from './scope.js';
import { instanceLabel, theName } from './state.js';

export const FOLLOW_SLACK_PX = 24;
// longer messages are clamped with a Show all toggle
export const LONG = 320;
export const ASIDE_DEFAULT = 'Direct messages between instances';
export const isLong = (m) => m.text.length > LONG || m.text.split('\n').length > 4;

// One message as the list shows it. s: the reducer state, for what the two ends are called (the ids themselves are
// their tooltip).
export function messageView(m, now, s) {
  const from = instanceLabel(m.from, s);
  const to = instanceLabel(m.to, s);
  const stale = outboxStale(m, now);
  return {
    id: m.id, delivery: m.delivery, human: m.from === 'human', from, to, route: `${from} -> ${to} (${m.from} -> ${m.to})`,
    milestone: m.milestoneId ?? '',
    state: stale ? 'queued · not picked up yet' : DELIVERY_LABEL[m.delivery] ?? m.delivery,
    tone: m.delivery === 'rejected' ? 'loud' : m.delivery === 'queued' || m.delivery === 'unknown' ? 'quiet' : undefined,
    stateTitle: m.local ? 'Accepted by the server; the orchestrator has not taken it up yet'
      : m.delivery === 'unknown' ? 'The acknowledgement timed out: it may or may not have arrived. It is not resent automatically.'
        : `Delivery: ${m.delivery}`,
    time: m.ts ? formatWhen(m.ts) : '--:--:--', ts: m.ts ?? '', text: m.text, long: isLong(m),
    truncated: m.truncated ? `shortened to ${CHAT_MAX} characters for display` : '',
    reason: m.reason ? (m.delivery === 'rejected' ? `rejected: ${m.reason}` : m.reason) : '',
  };
}

// onChange(): the panel rendered on its own account (a send, a queued message going stale), so whatever else
// shows the same messages can follow. shown(): whether the Messages tab is on screen.
export function createChatPanel({ getState, getControl, refresh, url = (suffix) => scopedUrl(null, suffix), onChange = null, shown = () => true }) {
  const listeners = new Set();
  // epoch: another chat (nothing carries over); reveal, bottom, scroll: what the list is asked to do once
  let snap = { messages: [], runId: null, aside: ASIDE_DEFAULT, count: 0, epoch: 0, reveal: 0, bottom: 0, scroll: 0 };
  const notify = () => { for (const fn of listeners) fn(); };
  const bump = (what) => {
    snap = { ...snap, [what]: snap[what] + 1 };
    notify();
  };
  const steer = createSteering({
    getState, getControl, refresh, url,
    onChange: () => {
      render();
      onChange?.();
    },
  });
  // the Messages composer is drawn by the activity island (src/chat/steer-composer.jsx); news that comes in on
  // another tab shows on its line until the tab is seen
  const composer = steer.mount({
    ids: { form: 'chat-form', to: 'chat-to', text: 'chat-text', count: 'chat-count', send: 'chat-send', block: 'chat-block', status: 'chat-status' },
    unseen: () => !shown(), onSent: () => bump('bottom'),
  });

  function render() {
    const now = Date.now();
    // the composers first: the list's aside says why nobody can be messaged
    const entries = steer.update(now);
    const s = getState();
    const queued = entries.filter((m) => m.delivery === 'queued').length;
    const rejected = entries.filter((m) => m.delivery === 'rejected').length;
    const unknown = entries.filter((m) => m.delivery === 'unknown').length;
    snap = {
      ...snap, runId: s?.runId ?? null, count: entries.length, messages: entries.map((m) => messageView(m, now, s)),
      aside: entries.length
        ? [plural(entries.length, 'message'), queued && `${queued} queued`, rejected && `${rejected} rejected`, unknown && `${unknown} unknown`].filter(Boolean).join(' · ')
        : !composer.snapshot().shown ? steer.blocked() : ASIDE_DEFAULT,
    };
    notify();
  }

  return {
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    render,
    // Lane shortcut: preselect the instance and put the cursor in the message box.
    compose(id) {
      render();
      if (!steer.recipients().some((r) => r.id === id)) {
        const who = theName(id, getState());
        composer.status(`${who.charAt(0).toUpperCase()}${who.slice(1)} cannot get messages right now`, 'error');
        return;
      }
      composer.compose(id);
      bump('scroll');
    },
    canMessage: steer.canMessage,
    // Another chat is on screen: its transcript must not carry over, nor anything a composer holds.
    reset() {
      snap = { ...snap, epoch: snap.epoch + 1 };
      steer.reset();
      render();
    },
    // The Messages tab is on screen again: the news line has been seen, a follower gets the newest message and a
    // reader the place they left.
    reveal() {
      composer.seen();
      bump('reveal');
    },
    // steering: the session behind the composer, for another composer of the same page to mount
    steering: steer, composer,
  };
}

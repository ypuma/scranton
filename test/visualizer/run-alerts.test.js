import test from 'node:test';
import assert from 'node:assert/strict';
import { createControlPanel } from '../../visualizer/public/js/control-panel.js';
import { createSettingsPage } from '../../visualizer/public/js/settings-page.js';
import { createState } from '../../visualizer/public/js/state.js';
import { installDom } from './fixtures/fake-dom.js';

const SECRET = 'private-file-X8742';
const flush = () => new Promise(resolve => setImmediate(resolve));
const event = (over = {}) => ({ type: 'hitl_request', seq: 4, runId: 'live', reason: SECRET, ts: new Date().toISOString(), ...over });

async function setup(t, { web = false, permission = true, mode = 'run', storage = new Map(), simulate = false } = {}) {
  const saved = new Map(['fetch', 'localStorage', 'sessionStorage', '__TAURI__', 'Notification', 'document'].map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const stats = { requested: 0, checked: 0, sent: [], focus: false };
  installDom();
  document.hasFocus = () => stats.focus;
  const state = { ...createState(), runId: 'live', execution: { simulated: simulate } };
  const doc = { v: 1, enabled: true, run: { runId: 'live', pid: 7, mode } };
  globalThis.fetch = async () => ({ status: 200, ok: true, json: async () => structuredClone(doc) });
  const local = new Map();
  const slot = m => ({ getItem: k => m.get(k) ?? null, setItem: (k,v) => m.set(k, v) });
  for (const [k,v] of [['sessionStorage', storage], ['localStorage', local]]) {
    Object.defineProperty(globalThis, k, { value: slot(v), configurable: true, writable: true });
  }
  globalThis.Notification = class {
    static permission = 'default';
    static async requestPermission() { stats.requested++; return this.permission = permission ? 'granted' : 'denied'; }
    constructor(title, options) { stats.sent.push({ title, ...options }); }
  };
  if (!web) globalThis.__TAURI__ = {
    notification: {
      async isPermissionGranted() { stats.checked++; return typeof permission === 'function' ? permission() : permission; },
      async requestPermission() { stats.requested++; return 'granted'; },
      sendNotification: payload => stats.sent.push(payload),
    },
    core: { async invoke(name, { options }) {
      assert.equal(name, 'plugin:notification|notify');
      if (stats.broken) throw new Error(SECRET);
      stats.sent.push(options);
    } },
  };
  const stub = { setHumanWhere() {}, setRunMode() {} };
  const panel = createControlPanel({
    dashboard: stub, pipeline: stub, lanes: stub, models: { sync() {}, selection: () => ({ models: {} }) },
    getState: () => state,
  });
  const settings = createSettingsPage({ topbar: panel.topbar });
  t.after(() => {
    panel.setMode('demo');
    for (const [k,d] of saved) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete globalThis[k];
    }
  });
  panel.setMode('live');
  await panel.refresh();
  await flush();
  const emit = (over, instant = false) => {
    const row = event(over);
    if (row.type === 'hitl_request' && state.lastSeq !== row.seq) state.hitl = { milestoneId: 'm1' };
    state.lastSeq = row.seq;
    if (['hitl_response', 'run_finished'].includes(row.type)) state.hitl = null;
    panel.onEvent(row, { instant });
  };
  return { stats, panel, emit, state, settings, local };
}

test('desktop notifications have a window mute distinct from browser permission', async t => {
  const storage = new Map();
  const { settings, stats, emit, local } = await setup(t, { storage });
  const prefs = () => settings.snapshot().notify;
  assert.ok(prefs().available && prefs().on);
  assert.match(prefs().hint, /window/i);
  assert.match(prefs().hint, /system/i);
  await settings.toggleNotify();
  assert.equal(prefs().on, false);
  assert.equal(local.size, 0);
  assert.deepEqual([...storage.values()], ['off']);
  emit();
  await flush();
  assert.equal(stats.checked + stats.requested + stats.sent.length, 0);
  await settings.toggleNotify();
  assert.equal(prefs().on, true);
  emit({ seq: 5 });
  await flush();
  assert.equal(stats.sent.length, 1);
  assert.equal(stats.requested, 0);
});

test('native events do not request permission on their own or fall back to the browser', async t => {
  const { emit, stats } = await setup(t, { permission: false });
  emit();
  await flush();
  assert.equal(stats.requested, 0);
  assert.deepEqual(stats.sent, []);
});

test('native messages are fixed text, only for a new live event of the current run', async t => {
  const { emit, panel, stats } = await setup(t);
  emit({}, true);
  emit({ runId: 'other' });
  emit({ seq: undefined });
  emit({ ts: 'not a date' });
  emit({ ts: new Date(Date.now() - 65000).toISOString() });
  emit();
  emit();
  emit({ type: 'run_finished', seq: 5, summary: SECRET, status: SECRET });
  panel.setReadOnly(true);
  emit({ seq: 8 });
  await flush();
  assert.equal(stats.sent.length, 0, 'pending permission checks were invalidated by switching to history');
  panel.setReadOnly(false);
  emit({ seq: 9 });
  emit({ seq: 9 });
  await flush();
  emit({ type: 'run_finished', seq: 10, summary: SECRET, status: SECRET });
  await flush();
  assert.equal(stats.sent.length, 2);
  assert.doesNotMatch(JSON.stringify(stats.sent), /private-file|live:|undefined/);
  assert.equal(stats.requested, 0);
});

for (const options of [{ mode: 'demo' }, { simulate: true }]) test('no operating system alerts from samples ' + JSON.stringify(options), async t => {
  const { emit, stats } = await setup(t, options);
  emit();
  emit({ type: 'run_finished', seq: 6 });
  await flush();
  assert.equal(stats.sent.length + stats.requested, 0);
});

test('the browser requests permission on the click and sends no event content', async t => {
  const { settings, stats, emit, local } = await setup(t, { web: true });
  emit();
  assert.equal(stats.requested, 0);
  await settings.toggleNotify();
  assert.equal(stats.requested, 1);
  assert.equal(local.get('scranton.notify'), 'on');
  emit({ seq: 5 });
  emit({ seq: 5 });
  emit({ type: 'run_finished', seq: 6, status: SECRET, summary: SECRET });
  await flush();
  assert.equal(stats.sent.length, 2);
  assert.doesNotMatch(JSON.stringify(stats.sent), /private-file|live:/);
  await settings.toggleNotify();
  emit({ seq: 7 });
  await flush();
  assert.equal(stats.sent.length, 2);
});

test('window mute cancels an outstanding permission check even after unmuting', async t => {
  const granted = Promise.withResolvers();
  const { settings, emit, stats } = await setup(t, { permission: () => granted.promise });
  emit();
  await settings.toggleNotify();
  await settings.toggleNotify();
  granted.resolve(true);
  await flush();
  assert.equal(stats.sent.length, 0);
  assert.equal(stats.checked, 1);
});

test('a failed native notification cannot reject the control loop or display plugin details', async t => {
  const { emit, stats, settings } = await setup(t);
  stats.broken = true;
  emit();
  await flush();
  assert.equal(stats.sent.length, 0);
  assert.match(settings.snapshot().notify.hint, /failed/i);
  assert.doesNotMatch(settings.snapshot().notify.hint, /private-file/);
  stats.broken = false;
  emit({ seq: 5 });
  await flush();
  assert.doesNotMatch(settings.snapshot().notify.hint, /failed/i);
  assert.equal(stats.sent.length, 1);
});

test('only an unattended, current tool decision may alert, without identifiers or arguments', async t => {
  const granted = Promise.withResolvers();
  const { panel, stats } = await setup(t, { permission: () => granted.promise });
  stats.focus = true;
  panel.onToolApproval(() => true);
  stats.focus = false;
  let alive = true;
  panel.onToolApproval(id => id === 'other');
  panel.onToolApproval(id => alive && id === 'live');
  alive = false;
  granted.resolve(true);
  await flush();
  assert.equal(stats.sent.length, 0);
  panel.onToolApproval(id => id === 'live');
  await flush();
  assert.deepEqual(stats.sent, [{ title: 'Tool approval needed', body: 'Open Scranton to review the request.' }]);
  assert.equal(stats.checked, 2);
});

test('the browser can block the notification request without changing run controls', async t => {
  const { panel, settings, stats, emit } = await setup(t, { web: true, permission: false });
  await settings.toggleNotify();
  emit();
  await flush();
  assert.equal(stats.requested, 1);
  assert.deepEqual(stats.sent, []);
  assert.equal(settings.snapshot().notify.available, false);
  assert.ok(panel.snapshot().gates.alive);
});

test('a session mute survives a reload in that window', async t => {
  const { emit, stats, settings } = await setup(t, { storage: new Map([['scranton.notify', 'off']]) });
  emit();
  await flush();
  assert.equal(settings.snapshot().notify.on, false);
  assert.equal(stats.checked + stats.sent.length, 0);
});

test('returning to the chat before permission resolves suppresses the delayed alert', async t => {
  const granted = Promise.withResolvers();
  const { stats, emit } = await setup(t, { permission: () => granted.promise });
  emit();
  stats.focus = true;
  emit({ seq: 7 });
  granted.resolve(true);
  await flush();
  assert.equal(stats.checked, 1);
  assert.equal(stats.sent.length, 0);
});

test('a browser permission error stays local to the alert setting', async t => {
  const { settings, panel } = await setup(t, { web: true });
  Notification.requestPermission = async () => { throw new Error(SECRET); };
  await settings.toggleNotify();
  assert.equal(settings.snapshot().notify.on, false);
  assert.match(settings.snapshot().notify.hint, /settings/i);
  assert.ok(panel.snapshot().gates.alive);
});

test('approval delivery is advisory and never calls the server or exposes the review digest', async t => {
  const { stats, panel } = await setup(t);
  const writes = [];
  globalThis.fetch = async (url, opts) => { if (opts?.method === 'POST') writes.push(url); return { status: 503 }; };
  let current = true;
  panel.onReview('delivery', () => current);
  current = false;
  await flush();
  assert.equal(stats.sent.length, 0);
  panel.onReview(SECRET, () => true);
  panel.onReview('plan', () => true);
  await flush();
  assert.deepEqual(writes, []);
  assert.deepEqual(stats.sent, [{ title: 'Plan ready for review', body: 'Open Scranton to review the request.' }]);
});

test('an answered human request is quiet if its desktop permission check finishes late', async t => {
  const grant = Promise.withResolvers();
  const { stats, emit } = await setup(t, { permission: () => grant.promise });
  emit();
  emit({ type: 'hitl_response', seq: 5, decision: 'retry' });
  grant.resolve(true);
  await flush();
  assert.equal(stats.checked, 1);
  assert.deepEqual(stats.sent, []);
});

test('a late permission check cannot resurrect an alert after visiting history and coming back', async t => {
  const grant = Promise.withResolvers();
  const { stats, emit, panel } = await setup(t, { permission: () => grant.promise });
  emit();
  panel.setReadOnly(true);
  panel.setReadOnly(false);
  grant.resolve(true);
  await flush();
  assert.equal(stats.checked, 1);
  assert.deepEqual(stats.sent, []);
});

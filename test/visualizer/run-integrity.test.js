import test from 'node:test';
import assert from 'node:assert/strict';
import { harness } from './fixtures/run-drawer.js';
import { createPipelineFormStore } from '../../visualizer/public/js/pipeline-form-store.js';
import { createSettingsStore } from '../../visualizer/public/js/settings-store.js';
import { PREFS_KEY } from '../../visualizer/public/js/prefs.js';

for (const task of [true, false]) for (const ok of [true, false]) {
  test((task ? 'Task' : 'Team') + ' start settling in another drawer cannot ' + (ok ? 'dismiss it' : 'place an error there'), async t => {
    const { panel, tick } = harness();
    t.after(() => panel.setMode('demo'));
    panel.setMode('live');
    await tick();
    const response = Promise.withResolvers();
    let starts = 0, callbacks = 0;
    const target = { title: 'First', workspace: '/a', start: () => { starts++; return response.promise; } };
    panel.openRun({ target, taskRun: task ? { host: false } : undefined, request: 'First' });
    await tick();
    const sending = panel.submitRun();
    assert.equal(starts, 1);
    panel.closeRun();
    panel.openRun({ target: { ...target, title: 'Second' }, request: 'Fresh', onStarted: () => callbacks++ });
    response.resolve({ ok, status: ok ? 202 : 409, error: 'First response' });
    await sending;
    assert.equal(callbacks, 0);
    const form = panel.runForm.snapshot();
    assert.equal(form.open, true);
    assert.equal(form.fields.request, 'Fresh');
    assert.equal(form.error, '');
    assert.equal(form.foot.submitting, false);
  });
}

test('rejected launch restores the submit guard and preserves the text', async t => {
  const { panel, tick } = harness();
  t.after(() => panel.setMode('demo'));
  panel.setMode('live');
  await tick();
  panel.openRun({ target: { title: 'New', workspace: '/a', start: async () => { throw Error('Disconnected'); } }, request: 'keep' });
  await tick();
  await panel.submitRun();
  const s = panel.runForm.snapshot();
  assert.equal(s.fields.request, 'keep');
  assert.match(s.error, /confirm|connection/i);
  assert.equal(s.foot.submitting, false);
});

test('the run summary only promises approvals that will be enforced', async t => {
  const h = harness();
  const form = h.panel.runForm;
  t.after(() => h.panel.setMode('demo'));
  await h.open();
  form.set('approveFiles', true);
  form.set('approveShell', true);
  form.set('approvalTimeout', '70');
  for (const mode of ['auto','bypass']) {
    form.set('permissions', mode);
    const s = form.snapshot();
    assert.doesNotMatch(s.optionsSummary, /asks before/);
    assert.equal(s.approvalsDisabled, true);
    assert.equal(s.timeoutDisabled, true);
  }
  form.set('permissions', 'ask');
  assert.match(form.snapshot().optionsSummary, /asks before commands and file changes/);
  assert.equal(form.snapshot().fields.approvalTimeout, '70');
});

const checks = { checks: [{ id: 'check', kind: 'test', command: 'npm test' }], setup: [], git: true };
function pendingProject(t) {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const scans = [];
  globalThis.fetch = async url => {
    if (url === '/api/pipeline') return Response.json({ available: true, reason: null, version: '0.1.0', models: [], sandbox: {} });
    const incoming = Promise.withResolvers();
    scans.push(incoming);
    return incoming.promise;
  };
  return { scans, store: createPipelineFormStore() };
}

test('automatic routing acquires one detection per project and protects the start until checks arrive', async t => {
  const { scans, store } = pendingProject(t);
  const loaded = store.open({ project: 'demo', task: 'hello', choice: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(scans.length, 1);
  assert.equal(store.snapshot().detecting, true);
  assert.match(store.build().error, /detect|looking for|loading/i);
  scans[0].resolve(Response.json(checks));
  await loaded;
  assert.equal(store.snapshot().detecting, false);
  assert.equal(store.snapshot().checks[0].command, 'npm test');
});

test('a late command scan cannot discard a more recent manual edit', async t => {
  const { scans, store } = pendingProject(t);
  const loaded = store.open({ fixed: true, project: 'a', task: 'hello' });
  await new Promise(resolve => setImmediate(resolve));
  scans[0].resolve(Response.json(checks));
  await loaded;
  const again = store.detectAgain();
  const key = store.snapshot().checks[0].key;
  store.setRow('check', key, 'command', 'npm test -- unit');
  scans.at(-1).resolve(Response.json(checks));
  await again;
  assert.equal(store.snapshot().checks[0].command, 'npm test -- unit');
  assert.doesNotMatch(store.snapshot().checksStatus.text, /suggested/);
});

test('preferences reload and merge changes made in other tabs', () => {
  const h = harness();
  const root = { dataset: {} };
  const settings = createSettingsStore({ root, loc: new URL('http://127.0.0.1:8123/') });
  h.storage.setItem(PREFS_KEY, JSON.stringify({ density: 'compact' }));
  settings.reload();
  assert.equal(root.dataset.density, 'compact');
  h.storage.setItem(PREFS_KEY, JSON.stringify({ density: 'airy' }));
  settings.savePrefs({ color: true });
  assert.equal(JSON.parse(h.storage.getItem(PREFS_KEY)).density, 'airy');
});

function engineProbe(t) {
  const available = { available: true, sandbox: {}, models: [], version: '0.1.0' };
  const doc = { status: 200, value: available, requests: 0 };
  const original = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (url !== '/api/pipeline') return Response.json(checks);
    doc.requests++;
    if (doc.status === 0) throw new Error('offline');
    return Response.json(doc.value, { status: doc.status });
  };
  t.after(() => { globalThis.fetch = original; });
  return { doc, available, store: createPipelineFormStore() };
}

test('the composer distinguishes run instructions from references to the engine in a bug report', async t => {
  const { doc, store } = engineProbe(t);
  for (const [task, engine] of [
    ['Run this on Team: clean up the parser.', 'team'],
    ['Fix the crash in Team mode.', 'pipeline'],
    ['Team-Modus an. Stelle den Parser um.', 'team'],
    ['Ändere das Label für den Team-Modus.', 'pipeline'],
  ]) {
    await store.open({ choice: true, task });
    assert.equal(store.snapshot().engine, engine);
    const title = engine === 'team' ? 'Team' : 'Pipeline';
    assert.ok(store.routeHint(task).startsWith(title + ' · '));
    assert.equal(store.snapshot().choice.automatic, store.routeHint(task));
    const probes = doc.requests;
    assert.equal(await store.route(task), engine);
    if (engine === 'team') assert.equal(doc.requests, probes);
    store.close();
  }
});

test('a failed runtime probe cannot redirect a pending request to Team', async t => {
  const { doc, store } = engineProbe(t);
  for (const status of [0, 500, 200]) {
    doc.status = status;
    doc.value = {};
    await store.open({ choice: true, task: 'Fix the tests' });
    const s = store.snapshot();
    assert.match(s.probeError, /check|answer/i);
    assert.ok(store.build().error);
    const route = await store.route('Fix the tests');
    assert.match(route.error, /check|answer/i);
    const count = doc.requests;
    assert.equal(await store.route('Use separate agents'), 'team');
    assert.equal(doc.requests, count);
    store.pickEngine('team');
    assert.equal(store.snapshot().engine, 'team');
    assert.equal(store.snapshot().probeError, '');
  }
  doc.status = 404;
  assert.equal(await store.route('Fix the tests'), 'team');
});

test('retry preserves an explicit Pipeline choice and restores it without dropping the task', async t => {
  const { doc, available, store } = engineProbe(t);
  await store.open({ choice: true, task: 'Fix the tests' });
  store.pickEngine('pipeline');
  for (const status of [0, 200]) {
    doc.status = status;
    doc.value = { ...available, available: false, reason: 'missing' };
    await store.retryInfo();
    const s = store.snapshot();
    assert.equal(s.choice.preference, 'pipeline');
    assert.equal(s.engine, 'pipeline');
    assert.equal(s.task, 'Fix the tests');
    assert.ok(store.build().error);
    assert.ok(s.unavailable || s.probeError);
  }
  doc.value = available;
  await store.retryInfo();
  assert.equal(store.snapshot().probeError, '');
  assert.equal(store.snapshot().unavailable, '');
  assert.equal(store.snapshot().choice.preference, 'pipeline');
});

test('a hidden follow-up after demo mode still detects the actual project and never sends demo options', async t => {
  const { store } = engineProbe(t);
  await store.open({ fixed: true, project: 'demo' });
  store.setDemo(true);
  store.close();
  await store.open({ fixed: true, project: 'other', shown: false });
  assert.equal(store.snapshot().demo, false);
  assert.equal(store.snapshot().checks[0].command, 'npm test');
});

test('a pending Team follow-up never borrows settings from a new drawer', async t => {
  const h = harness();
  t.after(() => h.panel.setMode('demo'));
  h.panel.setMode('live');
  await h.tick();
  const savedFetch = globalThis.fetch;
  const response = Promise.withResolvers();
  let called = false;
  globalThis.fetch = async (url, opts) => {
    if (url === '/api/models' && !called) { called = true; return response.promise; }
    return savedFetch(url, opts);
  };
  t.after(() => { globalThis.fetch = savedFetch; });
  const pending = h.panel.startFollowUp('Run it');
  h.panel.openRun({ request: 'New task' });
  response.resolve(await savedFetch('/api/models'));
  assert.ok(called);
  const result = await pending;
  assert.match(result.error, /changed|opened/i);
  assert.equal(h.posts.length, 0);
  assert.equal(h.panel.runForm.snapshot().fields.request, 'New task');
});

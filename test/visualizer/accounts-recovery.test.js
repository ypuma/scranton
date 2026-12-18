import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAccountsStore } from '../../visualizer/public/js/accounts-store.js';
import { createModelPickerStore } from '../../visualizer/public/js/model-picker-store.js';

const key = 'synthetic-only-sample';
const wait = () => new Promise(resolve => setImmediate(resolve));
const account = { id: 'openai', label: 'ChatGPT', status: 'signed_out', methods: ['oauth', 'api_key'] };
const login = { id: 'sample', provider: 'openai', state: 'waiting_code' };
const fake = (status, data) => Response.json(data, { status });

async function drawer(t, session = null) {
  const state = { accounts: [{ ...account }], login: session };
  const handlers = {};
  const requests = [];
  const gates = { on: true };
  const announce = [];
  const timers = { setTimeout: () => 0, clearTimeout() {} };
  t.mock.method(globalThis, 'fetch', async (url, opts = {}) => {
    requests.push(url);
    if (handlers[url]) return handlers[url](opts);
    if (url === '/api/auth/providers') return fake(200, { providers: [] });
    if (url === '/api/auth') return fake(200, state);
    return fake(202, { ok: true });
  });
  const s = createAccountsStore({ getControl: () => ({ gates }), timers, confirm: () => {}, announce: text => announce.push(text) });
  s.render();
  await s.refresh();
  s.open();
  await s.refresh();
  await wait();
  return { s, state, handlers, requests, gates, announce };
}

test('failed sign-in and cancellation survive successful polls and clear on a new action', async (t) => {
  const { s, handlers, state } = await drawer(t);
  handlers['/api/auth/login'] = () => fake(400, { error: 'Browser was unavailable' });
  await s.signIn('openai');
  await s.refresh();
  assert.match(s.snapshot().error, /Browser was unavailable/);
  state.login = login;
  await s.refresh();
  handlers['/api/auth/login/cancel'] = () => fake(409, { error: 'Session changed' });
  await s.cancelLogin();
  await s.refresh();
  assert.match(s.snapshot().error, /Session changed/);
  handlers['/api/auth/login/cancel'] = () => {
    state.login = null;
    return fake(202, { ok: true });
  };
  await s.cancelLogin();
  assert.equal(s.snapshot().error, '');
  assert.equal(s.snapshot().login.finished, true);
});

test('a late poll cannot hide a credential update, even if the request ignores abort', async (t) => {
  const { s, handlers, state } = await drawer(t);
  const old = structuredClone(state);
  let deliver;
  handlers['/api/auth'] = () => new Promise(resolve => { deliver = () => resolve(fake(200, old)); });
  const poll = s.refresh();
  delete handlers['/api/auth'];
  handlers['/api/auth/key'] = () => {
    state.accounts[0].status = 'signed_in';
    state.accounts[0].kind = 'api_key';
    return fake(202, { ok: true });
  };
  s.toggleKey('openai');
  s.setKey(key);
  const saving = s.submitKey();
  await wait();
  deliver();
  await Promise.all([poll, saving]);
  assert.equal(s.snapshot().rows[0].status, 'signed_in');
  assert.match(s.snapshot().status, /saved/i);
});

test('a sign-in code is bound to the waiting session, cleared on close and before sending, never echoed', async (t) => {
  const { s, handlers, state, gates, announce } = await drawer(t, login);
  s.setCode(key);
  assert.equal(s.snapshot().login.code.value, key);
  s.close();
  assert.equal(s.snapshot().login.code.value, '');
  s.open();
  await s.refresh();
  s.setCode(key);
  state.login = { ...login, id: 'next' };
  await s.refresh();
  assert.equal(s.snapshot().login.code.value, '');
  s.setCode(key);
  let deliver;
  handlers['/api/auth/login/input'] = () => new Promise(resolve => { deliver = () => resolve(fake(400, { error: 'echo ' + key })); });
  const sending = s.submitCode();
  assert.equal(s.snapshot().login.code.value, '');
  deliver();
  await sending;
  assert.ok(s.snapshot().login.code.note.text);
  assert.ok(!JSON.stringify([s.snapshot(), announce]).includes(key));
  gates.on = false;
  s.render();
  assert.equal(s.snapshot().login, null);
  assert.equal(s.accounts(), null);
});

test('late saves update accounts without restoring a closed form, announcing a secret or taking focus', async (t) => {
  const { s, handlers, state, announce } = await drawer(t);
  let deliver;
  handlers['/api/auth/key'] = () => new Promise(resolve => { deliver = () => {
    state.accounts[0].status = 'signed_in';
    state.accounts[0].kind = 'api_key';
    resolve(fake(202, { ok: true }));
  }; });
  s.toggleKey('openai');
  s.setKey(key);
  const saving = s.submitKey();
  s.close();
  s.open();
  const focus = s.snapshot().focus;
  deliver();
  await saving;
  await wait();
  assert.equal(s.snapshot().rows[0].status, 'signed_in');
  assert.equal(s.snapshot().key, null);
  assert.equal(s.snapshot().status, '');
  assert.deepEqual(s.snapshot().focus, focus);
  assert.ok(!JSON.stringify([s.snapshot(), announce]).includes(key));
});

test('changing provider endpoints or applying the preset cannot send a previous key to another provider', async (t) => {
  const { s, requests } = await drawer(t);
  s.toggleProvider();
  s.setProviderField('baseUrl', 'https://first.example/v1');
  s.setProviderField('key', key);
  s.setProviderField('baseUrl', 'https://second.example/v1');
  assert.equal(s.snapshot().provider.fields.key, '');
  s.setProviderField('key', key);
  s.preset();
  assert.equal(s.snapshot().provider.fields.key, '');
  await s.fetchModels();
  assert.ok(!requests.includes('/api/providers/discover'));
  s.close();
});

test('delayed account probes cannot restore a previous session after control is lost', async (t) => {
  const { s, handlers, gates } = await drawer(t);
  let deliver;
  handlers['/api/auth'] = () => new Promise(resolve => { deliver = () => resolve(fake(200, { accounts: [account], login })); });
  const poll = s.refresh();
  gates.on = false;
  s.render();
  deliver();
  await poll;
  assert.equal(s.snapshot().login, null);
  assert.equal(s.snapshot().open, false);
  assert.equal(s.accounts(), null);
});

test('an account change supersedes an old model list in an open run form', async (t) => {
  const catalog = (model) => fake(200, { providers: [{ id: 'openai', label: 'ChatGPT', signedIn: true, models: [{ id: model }] }] });
  let deliver, n = 0;
  t.mock.method(globalThis, 'fetch', async () => ++n === 1 ? new Promise(resolve => { deliver = () => resolve(catalog('old')); }) : catalog('new'));
  const s = createModelPickerStore({ canOpenAccounts: () => true });
  s.shown(true);
  const opening = s.open();
  s.setAccounts([{ ...account, status: 'signed_in' }]);
  await wait();
  deliver();
  await opening;
  assert.equal(s.catalog().providers[0].models[0].id, 'new');
});

test('a failed first snapshot retries with backoff and stops polling after support is known', async (t) => {
  for (const final of [200, 404]) {
    const queue = new Map();
    const timers = { setTimeout(fn, ms) { queue.set(fn, ms); return fn; }, clearTimeout(fn) { queue.delete(fn); } };
    let n = 0;
    const fetch = t.mock.method(globalThis, 'fetch', async () => ++n < 3 ? fake(503, {}) : fake(final, { accounts: [account], login: null }));
    const store = createAccountsStore({ getControl: () => ({ gates: { on: true } }), timers });
    store.render();
    await wait();
    let last = 0;
    for (let i = 0; i < 2; i++) {
      assert.equal(queue.size, 1);
      const [[retry, ms]] = queue;
      assert.ok(ms > last && ms <= 30000);
      last = ms;
      queue.clear();
      retry();
      await wait();
    }
    assert.equal(store.available(), final === 200);
    assert.equal(n, 3);
    assert.equal(queue.size, 0);
    fetch.mock.restore();
  }
});

test('a lost login does not report a pre-existing sign-in or API key as new OAuth success', async (t) => {
  const { s, handlers, state } = await drawer(t);
  for (const kind of ['api_key', 'oauth']) {
    state.accounts[0] = { ...account, status: 'signed_in', kind };
    await s.refresh();
    handlers['/api/auth/login'] = () => {
      state.login = { ...login, id: 'login-' + kind };
      return fake(202, { id: state.login.id });
    };
    await s.signIn('openai');
    state.login = null;
    await s.refresh();
    assert.equal(s.snapshot().login.finished, true);
    assert.doesNotMatch(s.snapshot().login.title, /^Signed in/);
    assert.match(s.snapshot().login.text, /result|confirm/i);
    s.dismiss();
  }
});

test('a cancellation completed while closed announces cancellation instead of failure', async (t) => {
  const { s, state, handlers, announce } = await drawer(t, login);
  let deliver;
  handlers['/api/auth/login/cancel'] = () => new Promise(resolve => { deliver = () => {
    state.login = null;
    resolve(fake(202, { ok: true }));
  }; });
  const pending = s.cancelLogin();
  s.close();
  deliver();
  await pending;
  assert.equal(announce.length, 1);
  assert.match(announce[0], /cancelled/i);
});

test('a temporary provider-list failure shows a retry and keeps the last good controls', async (t) => {
  const { s, handlers } = await drawer(t);
  assert.ok(s.snapshot().add);
  s.close();
  handlers['/api/auth/providers'] = () => fake(503, {});
  s.open();
  await wait();
  assert.ok(s.snapshot().add);
  assert.ok(s.snapshot().providerError);
  delete handlers['/api/auth/providers'];
  await s.reloadProviders();
  assert.equal(s.snapshot().providerError, '');
});

test('a pending or failed first catalog load cannot silently replace a saved model on a used role', async (t) => {
  const choice = { provider: 'openai', model: 'chosen' };
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: () => JSON.stringify({ dwight: choice, pam: choice }), setItem() {},
  } });
  t.after(() => old ? Object.defineProperty(globalThis, 'localStorage', old) : delete globalThis.localStorage);
  let deliver;
  let attempt = 0;
  t.mock.method(globalThis, 'fetch', () => ++attempt === 1 ? new Promise(resolve => { deliver = () => resolve(fake(503, {})); })
    : Promise.resolve(fake(200, { providers: [{ id: 'openai', signedIn: true, models: [{ id: 'chosen' }] }] })));
  const s = createModelPickerStore({ canOpenAccounts: () => true });
  const opened = s.open();
  t.after(() => deliver());
  assert.equal(s.selection().field, 'models.dwight');
  deliver();
  await opened;
  assert.equal(s.selection().field, 'models.dwight');
  assert.equal(s.selection({ task: true }).field, 'models.pam');
  assert.deepEqual(s.selection({ demo: true }), { models: {} });
  await s.open();
  assert.deepEqual(s.selection(), { models: { dwight: choice } });
  assert.deepEqual(s.selection({ task: true }), { models: { pam: choice } });
});

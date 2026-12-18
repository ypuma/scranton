// The Accounts drawer as the island draws it (visualizer/src/accounts/) from accounts-store.js, against a fake
// /api/auth: the Google Antigravity row signs in through the browser flow and never asks for a key, while the
// Gemini row keeps its key button; the sign-in panel's address, Open again, Cancel, Done and the pasted address.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { ANTIGRAVITY, ANTIGRAVITY_CODE_TEXT, ANTIGRAVITY_INPUT_ERROR, GEMINI_NOTE } from '../../visualizer/public/js/accounts.js';
import { createAccountsStore } from '../../visualizer/public/js/accounts-store.js';
import { islandsSkip, loadIsland, host, view as $, assertSameNode } from './fixtures/islands.js';

const ACCOUNTS = [
  { id: 'anthropic', label: 'Claude (Pro/Max)', status: 'signed_out', kind: null, methods: ['oauth', 'api_key'] },
  { id: 'openai', label: 'ChatGPT', status: 'signed_out', kind: null, methods: ['oauth', 'api_key'] },
  { id: 'google-antigravity', label: 'Google Antigravity', status: 'signed_out', kind: null, methods: ['oauth'] },
  { id: 'google', label: 'Gemini', status: 'signed_out', kind: null, methods: ['api_key'] },
];
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=s';
// synthetic: no real sign-in is involved
const REDIRECT = 'http://localhost:51121/oauth-callback?code=4%2F0Ab-synthetic&state=s';

async function drawer(t) {
  const { act, mountAccounts } = await loadIsland('accounts/index.jsx');
  const server = { accounts: ACCOUNTS.map((a) => ({ ...a })), login: null };
  const posts = [];
  const answers = { '/api/auth/login': () => [202, { id: `G${posts.filter((p) => p.url === '/api/auth/login').length}` }] };
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (url, init = {}) => {
    if (init.method === 'POST') {
      posts.push({ url, body: JSON.parse(init.body) });
      const [status, body] = answers[url]?.() ?? [202, { ok: true }];
      return Response.json(body, { status });
    }
    if (url === '/api/auth') return Response.json(structuredClone(server));
    if (url === '/api/auth/providers') return Response.json({ providers: [] });
    return new Response('{}', { status: 404 });
  };
  const confirms = [];
  // polling is the store's own timer; the test asks again by hand
  const timers = { setTimeout: () => 0, clearTimeout() {} };
  const store = createAccountsStore({ getControl: () => ({ gates: { on: true, alive: false } }), confirm: (c) => confirms.push(c), timers });
  const launcher = document.createElement('button');
  launcher.textContent = 'Accounts';
  document.body.append(launcher);
  launcher.focus();
  let mounted;
  await act(async () => { mounted = mountAccounts(host('accounts'), { store }); });
  const unmount = async () => {
    if (!mounted) return;
    await act(async () => mounted.unmount());
    mounted = null;
    launcher.remove();
  };
  t.after(unmount);
  const settle = () => act(async () => { await sleep(0); await store.refresh(); await sleep(20); });
  const press = (el) => act(async () => { el.click(); await sleep(20); });
  const row = (id) => {
    const li = document.querySelector(`[data-row="${id}"]`);
    if (!li) return null;
    const button = (action) => li.querySelector(`[data-action="${action}"]`);
    return {
      li, text: li.textContent, signIn: button('signin'), key: button('key'), again: button('again'), signOut: button('signout'),
      unkey: button('unkey'), remove: button('remove'), help: [...li.querySelectorAll('button')].find((b) => b.textContent.includes('Usage and model availability')) ?? null,
    };
  };
  const type = (id, text) => act(async () => {
    const input = $(id).input;
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, text);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  return { store, server, posts, confirms, settle, press, row, type, act, unmount };
}

test('drawer: the Antigravity row signs in through the browser flow, never asks for a key, and Gemini keeps its key button', { skip: islandsSkip }, async (t) => {
  const d = await drawer(t);
  await d.act(async () => d.store.render());
  await d.settle();
  await d.act(async () => { assert.equal(d.store.open(), true); });
  await d.settle();
  assert.equal(document.querySelector('#accounts dialog').open, true);

  const g = d.row(ANTIGRAVITY);
  assert.match(g.text, /^Google AntigravitySigned outSign in with/, 'the name, then the state, and no kind');
  assert.equal(g.li.querySelector('[aria-label="Signed out"]') !== null, true, 'the state has its dot, named for screen readers');
  assert.match(g.text, /Sign in with your Google account, no API key needed\. The sign-in stays on this computer and is refreshed here; the model calls are made from this computer\./);
  assert.ok(g.help, 'usage and availability fold behind their own toggle');
  assert.doesNotMatch(g.li.textContent.split('Usage and model availability')[0], /Usable in Team and Pipeline runs/, 'the guidance is folded, the status and the sign-in are not');
  assert.deepEqual([g.signIn?.textContent, g.signIn.getAttribute('aria-label'), g.signIn.dataset.variant], ['Sign in', 'Sign in to Google Antigravity', 'primary'], "the sign-in is the row's main action");
  assert.deepEqual([g.key, g.unkey, g.signOut, g.remove], [null, null, null, null], 'no API key on this row');
  const gem = d.row('google');
  assert.ok(gem.text.includes(GEMINI_NOTE));
  assert.deepEqual([gem.signIn, gem.key?.textContent], [null, 'Add API key']);
  // the key form opens inside its row, with the provider's hint and the password field focused
  await d.press(gem.key);
  assert.equal(d.row('google').li.querySelector('#key-panel') !== null, true, 'the form sits in the Gemini row');
  assert.equal($('key-title').textContent, 'API key for Gemini');
  assert.equal($('key-input').input.getAttribute('type'), 'password');
  assertSameNode(document.activeElement, $('key-input').input, 'the key field has focus');
  await d.press($('key-cancel').el);
  assert.equal($('key-panel').missing, true);

  await d.press(g.signIn);
  await d.settle();
  assert.deepEqual(d.posts, [{ url: '/api/auth/login', body: { provider: ANTIGRAVITY } }], 'the same login route as Claude and ChatGPT');
  d.server.login = { id: 'G1', provider: ANTIGRAVITY, state: 'waiting_browser', authUrl: AUTH_URL, startedAt: '2026-11-11T12:00:00.000Z' };
  await d.settle();
  assert.equal($('login-panel').missing, undefined);
  assert.equal($('login-title').textContent, 'Signing in to Google Antigravity');
  assert.equal($('login-progress').textContent, 'Finish signing in to Google Antigravity in your browser. This page updates by itself.');
  assert.equal($('login-url').textContent, AUTH_URL);
  assert.equal($('login-code').missing, true, 'no code field while the browser flow can still return');
  assert.equal(d.row(ANTIGRAVITY).signIn.getAttribute('aria-disabled'), 'true', 'one sign-in at a time');
  assert.notEqual(d.row('google').key.getAttribute('aria-disabled'), 'true', 'the Gemini key is a separate credential and stays usable');

  await d.press($('login-reopen').el);
  assert.deepEqual(d.posts.at(-1), { url: '/api/auth/login/open', body: { id: 'G1' } }, 'Open again names the session only');
  assert.equal($('login-reopen').el.getAttribute('aria-disabled'), 'true', 'it cools down but keeps focus');

  await d.press($('login-cancel').el);
  assert.deepEqual(d.posts.at(-1), { url: '/api/auth/login/cancel', body: { id: 'G1' } });
  d.server.login = { ...d.server.login, state: 'cancelled' };
  await d.settle();
  assert.equal($('login-progress').textContent, 'Sign-in to Google Antigravity cancelled. Nothing was changed.');
  assert.equal($('login-dismiss').missing, undefined);
  await d.press($('login-dismiss').el);
  assert.equal($('login-panel').missing, true);
  assert.notEqual(d.row(ANTIGRAVITY).signIn.getAttribute('aria-disabled'), 'true', 'a cancelled sign-in can be started again');

  await d.press(d.row(ANTIGRAVITY).signIn);
  await d.settle();
  assert.deepEqual(d.posts.at(-1), { url: '/api/auth/login', body: { provider: ANTIGRAVITY } });
  d.server.login = { id: 'G2', provider: ANTIGRAVITY, state: 'waiting_code', authUrl: AUTH_URL };
  await d.settle();
  assert.equal($('login-code').missing, undefined, 'the pasted redirect address finishes it when the callback does not return');
  assert.equal($('login-progress').textContent, `Finish signing in to Google Antigravity in your browser. ${ANTIGRAVITY_CODE_TEXT}`);
  assert.match($('login-code').textContent, /Address of the page after sign-in/);
  assert.match($('login-code').textContent, /the whole http:\/\/localhost address/);
  const sent = d.posts.length;
  await d.type('login-code-input', ' 4/0Ab-synthetic ');
  await d.act(async () => { $('login-code').el.requestSubmit(); await sleep(20); });
  assert.equal(d.posts.length, sent, 'a bare code is not sent');
  assert.deepEqual([$('login-code-error').textContent, $('login-code-input').input.getAttribute('aria-invalid')], [ANTIGRAVITY_INPUT_ERROR, 'true']);
  await d.type('login-code-input', ' 4/0Ab-synthetic x');
  assert.equal($('login-code-error').textContent, '', 'typing clears the error');
  await d.type('login-code-input', ` ${REDIRECT} `);
  await d.act(async () => { $('login-code').el.requestSubmit(); await sleep(20); });
  assert.deepEqual(d.posts.at(-1), { url: '/api/auth/login/input', body: { id: 'G2', value: REDIRECT } });

  d.server.login = { ...d.server.login, state: 'done' };
  d.server.accounts = d.server.accounts.map((a) => (a.id === ANTIGRAVITY ? { ...a, status: 'signed_in', kind: 'oauth' } : a));
  await d.settle();
  assert.equal($('login-title').textContent, 'Signed in to Google Antigravity');
  const on = d.row(ANTIGRAVITY);
  assert.match(on.text, /Signed in.*OAuth/);
  assert.match(on.text, /Google account sign-in, refreshed automatically\. The sign-in stays on this computer and is refreshed here; the model calls are made from this computer\./);
  assert.deepEqual([on.signIn, Boolean(on.signOut), on.key], [null, true, null]);
  assert.ok(on.help);
  d.server.accounts = d.server.accounts.map((a) => a.id === ANTIGRAVITY ? { ...a, status: 'expired', detail: 'Renewal failed. Sign in again.' } : a);
  await d.settle();
  assert.match(d.row(ANTIGRAVITY).text, /Renewal failed\. Sign in again\./, 'credential errors remain fully visible');
  assert.equal(d.row(ANTIGRAVITY).help, null, 'no secondary guidance beside an error');

  await d.press(d.row(ANTIGRAVITY).signOut);
  assert.equal(d.confirms.length, 1);
  assert.equal(d.confirms[0].title, 'Sign out of Google Antigravity?');
  await d.act(async () => { await d.confirms[0].action(); });
  assert.deepEqual(d.posts.at(-1), { url: '/api/auth/logout', body: { provider: ANTIGRAVITY } });

  assert.ok(!d.posts.some((p) => p.url === '/api/auth/key' || 'key' in p.body), 'no request of the Antigravity flow carries a key');
  assert.match(d.row('google').text, /No key/, 'the Gemini fallback is untouched');
  assert.ok(d.row('google').key);
});

test('the copy fallback selects the address and names the key of this platform', { skip: islandsSkip }, async (t) => {
  for (const [platform, mod] of [['MacIntel', 'Cmd'], ['Win32', 'Ctrl'], ['Linux x86_64', 'Ctrl']]) {
    const d = await drawer(t);
    await d.act(async () => d.store.render());
    await d.settle();
    await d.act(async () => { d.store.open(); });
    d.server.login = { id: 'C1', provider: 'openai', state: 'waiting_browser', authUrl: 'https://accounts.example/auth' };
    await d.settle();
    Object.defineProperty(navigator, 'platform', { value: platform, configurable: true });
    // the clipboard refuses, as navigator.clipboard does without a user grant
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { throw new Error('denied'); } }, configurable: true });
    await d.press($('login-copy').el);
    assert.equal($('login-copy-status').textContent, `Selected - press ${mod}+C to copy`, platform);
    assert.equal(getSelection().toString(), 'https://accounts.example/auth', 'the address is selected for the shortcut');
    await d.act(async () => { d.store.close(); });
    await d.unmount();
  }
});

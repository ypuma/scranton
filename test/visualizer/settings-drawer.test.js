// The Settings drawer (visualizer/src/settings/): appearance applied to the page root as it changes, the run defaults
// the New run form starts with, the remembered workflow, the notification bell's other handle, and Accounts and
// Agents opened in its place. The stores are settings-store.js and the page's own controls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { PREFS_KEY, RUN_DEFAULTS_KEY } from '../../visualizer/public/js/prefs.js';
import { WORKFLOW_KEY } from '../../visualizer/public/js/control.js';
import { createSettingsStore, PARALLEL_HINT, PARALLEL_BAD } from '../../visualizer/public/js/settings-store.js';
import { createMcpStore } from '../../visualizer/public/js/mcp-store.js';
import { createUpdateStore } from '../../visualizer/public/js/update-store.js';
import { islandsSkip, loadIsland, host, view as $, assertSameNode } from './fixtures/islands.js';

const island = { skip: islandsSkip };

function fakePage(fields = {}) {
  const listeners = new Set();
  const calls = [];
  let snap = { notify: { available: true, on: false, hint: 'when a run needs you or ends' }, controls: true, accounts: true, agents: true, ...fields };
  return {
    calls,
    snapshot: () => snap,
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    set(change) { snap = { ...snap, ...change }; for (const fn of listeners) fn(); },
    toggleNotify: () => calls.push('bell'),
    openAccounts: () => calls.push('accounts'),
    openAgents: () => calls.push('agents'),
  };
}

async function drawer({ page = fakePage(), stored = {}, mcp = null } = {}) {
  const { mountSettings, act } = await loadIsland('settings/index.jsx');
  localStorage.clear();
  for (const [k, v] of Object.entries(stored)) localStorage.setItem(k, v);
  const root = document.createElement('html');
  const back = document.createElement('button');
  document.body.append(back);
  const settings = createSettingsStore({ root, loc: new URL('http://192.168.1.20:1725/') });
  let d;
  await act(async () => { d = mountSettings(host('settings'), { settings, page, mcp, updates: createUpdateStore({ tauri: null }), returnFocus: back }); });
  const run = (fn) => act(async () => { await fn(); await new Promise((r) => setTimeout(r, 0)); });
  // as a press of the view bar's Settings button leaves it: focused, and where focus goes back to
  back.focus();
  await run(() => d.open());
  const dialog = () => document.querySelector('#settings dialog');
  // the drawer slides out before its dialog closes; without a transition in this DOM that is its 300 ms backstop
  const closed = () => act(() => sleep(350));
  const segment = (group, label) => [...document.querySelectorAll(`[role="radiogroup"][aria-label="${group}"] [role="radio"]`)].find((b) => b.textContent === label);
  const button = (label) => [...dialog().querySelectorAll('button')].find((b) => b.textContent === label || b.getAttribute('aria-label') === label);
  const type = (id, text) => run(() => {
    const input = $(id).input;
    const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    set.call(input, text);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  return { d, root, back, page, run, dialog, segment, button, type, settings, closed };
}

test('appearance: density, animations and status colors are saved and set on the page root at once', island, async () => {
  const s = await drawer({ stored: { [PREFS_KEY]: JSON.stringify({ density: 'airy' }) } });
  assert.equal(s.dialog().open, true);
  assert.equal(s.root.dataset.density, 'airy', 'what was stored applies before anything opens');
  assert.equal(s.segment('Density', 'Airy').getAttribute('aria-checked'), 'true');
  await s.run(() => s.segment('Density', 'Compact').click());
  await s.run(() => s.segment('Animations', 'Off').click());
  assert.equal(s.root.dataset.color, 'off', 'status colour is opt-in');
  await s.run(() => $('prefs-color').input.click());
  assert.equal(s.root.dataset.color, undefined);
  assert.equal(JSON.parse(localStorage.getItem(PREFS_KEY)).color, true);
  await s.run(() => $('prefs-color').input.click());
  assert.deepEqual({ ...s.root.dataset }, { density: 'compact', motion: 'off', color: 'off' });
  assert.deepEqual(JSON.parse(localStorage.getItem(PREFS_KEY)), { density: 'compact', motion: 'off', color: false });
  await s.run(() => s.segment('Density', 'Comfortable').click());
  assert.equal(s.root.dataset.density, undefined, 'a default sets no attribute');
});

test('run defaults: a whole number from 1 to 32 or nothing is saved; anything else stays typed with its hint', island, async () => {
  const s = await drawer({ stored: { [RUN_DEFAULTS_KEY]: JSON.stringify({ maxParallel: 4, sandbox: 'docker' }) } });
  assert.equal($('prefs-parallel').value, '4');
  assert.match(document.getElementById('settings').textContent, /Docker container/);
  await s.type('prefs-parallel', '40');
  assert.equal($('prefs-parallel').value, '40', 'the field keeps what was typed');
  assert.match(document.getElementById('settings').textContent, new RegExp(PARALLEL_BAD));
  assert.equal($('prefs-parallel').input.getAttribute('aria-invalid'), 'true');
  assert.equal(JSON.parse(localStorage.getItem(RUN_DEFAULTS_KEY)).maxParallel, 4, 'not saved');
  await s.type('prefs-parallel', '12');
  assert.equal(JSON.parse(localStorage.getItem(RUN_DEFAULTS_KEY)).maxParallel, 12);
  assert.doesNotMatch(document.getElementById('settings').textContent, new RegExp(PARALLEL_BAD));
  assert.match(document.getElementById('settings').textContent, new RegExp(PARALLEL_HINT.replace(/[.()]/g, '\\$&')));
  await s.type('prefs-parallel', '');
  assert.deepEqual(JSON.parse(localStorage.getItem(RUN_DEFAULTS_KEY)), { sandbox: 'docker' }, 'empty: the project decides');
  await s.run(() => s.settings.setSandbox(''));
  assert.deepEqual(JSON.parse(localStorage.getItem(RUN_DEFAULTS_KEY)), {}, "the project's configuration is no stored choice");
});

test('workflow: the remembered stages are said, and forgotten on request', island, async () => {
  const s = await drawer({ stored: { [WORKFLOW_KEY]: JSON.stringify({ stages: { oscar: 1 } }) } });
  assert.equal($('prefs-workflow-note').textContent, 'New run starts with the gate stages you used last.');
  await s.run(() => $('prefs-workflow-reset').el.click());
  assert.equal(localStorage.getItem(WORKFLOW_KEY), '');
  assertSameNode(document.activeElement, $('prefs-workflow-note').el, 'focus stays where the button was');
  assert.match($('prefs-workflow-note').textContent, /^New run starts with the stages of the project's configuration\./);
  assert.equal($('prefs-workflow-reset').missing, true);
});

test('notifications: the box mirrors the bell and presses it; a blocked or missing bell says why', island, async () => {
  const s = await drawer();
  assert.deepEqual([$('prefs-notify').checked, $('prefs-notify').disabled], [false, false]);
  await s.run(() => $('prefs-notify').input.click());
  assert.deepEqual(s.page.calls, ['bell']);
  await s.run(() => s.page.set({ notify: { available: true, on: true, hint: 'when a run needs you or ends' } }));
  assert.equal($('prefs-notify').checked, true);
  await s.run(() => s.page.set({ notify: { available: false, on: false, hint: "blocked for this page in the browser's site settings" } }));
  assert.deepEqual([$('prefs-notify').checked, $('prefs-notify').disabled], [false, true]);
  assert.match(document.getElementById('settings').textContent, /blocked for this page/);
});

test('links: Settings steps aside for Accounts and Agents; a page without controls says where they are', island, async () => {
  const s = await drawer();
  await s.run(() => $('prefs-agents').el.click());
  assert.deepEqual(s.page.calls, ['agents']);
  await s.closed();
  assert.equal(s.dialog()?.open ?? false, false, 'one modal at a time');

  const off = await drawer({ page: fakePage({ controls: false, accounts: false, agents: false }) });
  assert.deepEqual([$('prefs-accounts').missing, $('prefs-agents').missing, $('prefs-links-note').hidden], [true, true, false]);
  await off.run(() => off.button('Close').click());
  await off.closed();
  assert.equal(off.dialog()?.open ?? false, false);
  assertSameNode(document.activeElement, off.back, 'focus goes back to the Settings button');
});

test('Code Mode in Settings adds a server and checks its methods without showing credentials', island, async () => {
  const commands = [];
  const mcp = createMcpStore({ core: { async invoke(command, args) {
    commands.push({ command, ...args });
    if (args.action === 'test') return { tools: ['mcp__ledger__get_invoice'], errors: [] };
    return { supported: true, servers: args.action === 'list' ? [] : [{ name: args.name, type: 'http', enabled: true, autoApprove: 0 }] };
  } } });
  const s = await drawer({ mcp });
  assert.match(s.dialog().textContent, /Code Mode/);
  await s.run(() => s.button('Add server').click());
  await s.type('mcp-name', 'ledger');
  await s.type('mcp-target', 'https://example.invalid/mcp');
  await s.run(() => s.button('Save server').click());
  assert.deepEqual(commands.at(-1), { command: 'mcp_manage', action: 'add', name: 'ledger', entry: { url: 'https://example.invalid/mcp' } });
  assert.doesNotMatch(s.dialog().textContent, /example\.invalid/);
  await s.run(() => s.button('Check tools').click());
  assert.match(s.dialog().textContent, /get_invoice/);
  assert.deepEqual(commands.map(c => c.action), ['list', 'add', 'test']);
});

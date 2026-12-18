// The desktop app's auto-update in Settings (.enma/updater-contract.md §4, §5): the status object of the Rust shell
// rendered for every state, the busy reason that holds Restart and update back, the toggles and buttons calling the
// shell's commands, the `update-status` event, the browser fallback, and release notes kept as plain text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  UPDATE_STATES, RELEASES_URL, BROWSER_TEXT, UNAVAILABLE_TEXT, parseStatus, stateLine, busyReason, readyText, updateActions,
  notesOf, plainNotes, lastCheckText, refusal, updaterApi,
} from '../../visualizer/public/js/updates.js';
import { createUpdateStore } from '../../visualizer/public/js/update-store.js';
import { islandsSkip, loadIsland, host, view as $ } from './fixtures/islands.js';

const tick = () => new Promise((r) => setImmediate(r));
const island = { skip: islandsSkip };
const SCRIPT_NOTES = 'Fixes:\r\n- <script>alert(1)</script> no longer runs\n\n\n\n- <img src=x onerror=alert(2)>';

const status = (fields = {}) => ({ current: '0.6.0', autoCheck: true, autoInstall: true, state: 'idle', ...fields });
const offer = (state, fields = {}) => status({ state, available: { version: '0.7.0', notes: 'Faster start.', date: '2026-11-24T10:00:00Z' }, ...fields });

// What the page sees as globalThis.__TAURI__. answers: per command a value, or a function of the args that may throw.
function fakeShell(answers = {}) {
  const calls = [];
  const listeners = [];
  const tauri = {
    core: {
      invoke: async (name, args) => {
        calls.push(args === undefined ? [name] : [name, args]);
        const a = answers[name];
        return typeof a === 'function' ? a(args) : a;
      },
    },
    event: { listen: async (name, fn) => { listeners.push([name, fn]); return () => {}; } },
  };
  const emit = (payload) => { for (const [name, fn] of listeners) if (name === 'update-status') fn({ event: name, id: 1, payload }); };
  return { tauri, calls, listeners, emit };
}

// server: what GET /api/app/busy answers (a function of the call count), or nothing for a server without it.
// The store renders into the Updates group of Settings and the ready line of the top bar, as the islands do.
async function panel(shell, { server, busyEvery = 0 } = {}) {
  const { act, h, mountIsland, UpdatesSection, UpdateReady } = await loadIsland('settings/updates.jsx');
  const asked = [];
  const fetcher = async (url, init) => {
    asked.push([url, init]);
    return server ? Response.json(server(asked.length)) : new Response('', { status: 404 });
  };
  const u = createUpdateStore({ tauri: shell?.tauri, now: () => Date.parse('2026-11-24T12:00:00Z'), fetcher, busyEvery });
  await act(async () => {
    mountIsland(host('updates'), h(UpdatesSection, { updates: u }));
    mountIsland(host('top'), h(UpdateReady, { updates: u }));
    await tick();
  });
  const click = (id) => act(async () => { $(id).el.click(); await tick(); });
  const emit = (payload) => act(async () => { shell.emit(payload); await tick(); });
  const wait = (ms) => act(() => new Promise((r) => setTimeout(r, ms)));
  return { u, asked, click, emit, wait, act };
}

test('panel: Restart and update is disabled with the busy reason, in Settings and in the ready line', island, async () => {
  const shell = fakeShell({ update_status: offer('ready', { busy: { running: 0, waitingForHuman: 1 } }) });
  const { emit } = await panel(shell);
  assert.deepEqual(shell.calls, [['update_status']]);
  assert.equal($('prefs-update-state').textContent, 'Scranton 0.7.0 is ready - installs at the next start');
  assert.deepEqual([$('prefs-update-install').hidden, $('prefs-update-install').disabled], [false, true]);
  assert.deepEqual([$('prefs-update-busy').hidden, $('prefs-update-busy').textContent], [false, 'Restart and update waits: a run waits for your answer']);
  assert.deepEqual([$('update-ready').hidden, $('update-ready-text').textContent], [false, 'Scranton 0.7.0 is ready - installs at the next start']);
  assert.deepEqual([$('update-ready-restart').disabled, $('update-ready-busy').textContent], [true, '(a run waits for your answer)']);
  assert.equal($('update-ready-restart').el.getAttribute('aria-describedby'), 'update-ready-busy');

  await emit(offer('ready', { busy: { running: 0, waitingForHuman: 0 } }));
  assert.deepEqual([$('prefs-update-install').disabled, $('prefs-update-busy').hidden, $('update-ready-restart').disabled, $('update-ready-busy').hidden], [false, true, false, true]);
});

test('panel: the server says when the runs are done; the shell keeps the counts of its last refusal', island, async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const stale = offer('ready', { error: 'busy', busy: { running: 2, waitingForHuman: 0 } });
  let counts = { running: 1, waitingForHuman: 0 };
  const shell = fakeShell({ update_status: stale, update_install: () => { throw offer('ready', { error: 'busy', busy: { running: 0, waitingForHuman: 1 } }); } });
  const { u, asked, emit, wait, act } = await panel(shell, { server: () => counts, busyEvery: 5 });
  // leaving the ready state ends the asking, also when an assertion fails first
  t.after(() => emit(offer('installing')));
  await wait(0);
  assert.equal(asked[0][0], '/api/app/busy');
  assert.deepEqual([asked[0][1].headers, asked[0][1].credentials, asked[0][1].cache], [{ 'X-Scranton-Client': '1' }, 'same-origin', 'no-store']);
  assert.equal($('prefs-update-busy').textContent, 'Restart and update waits: 1 run active', 'the server over the stale shell counts');

  counts = { running: 0, waitingForHuman: 0 };
  await act(async () => { t.mock.timers.tick(30); await tick(); });
  assert.ok(asked.length >= 2, 'asked again while the update waits');
  assert.deepEqual([$('prefs-update-install').disabled, $('prefs-update-busy').hidden, $('update-ready-restart').disabled], [false, true, false]);

  // read as the refusal lands, before the next poll of the server can answer again
  await act(async () => u.install());
  assert.deepEqual(u.snapshot().action, { text: 'Not now: a run waits for your answer. Restart and update when the runs are done.', tone: 'error' }, 'a refused install is the newest word');
  assert.equal(u.snapshot().ready.disabled, true);

  await emit(offer('installing'));
  const after = asked.length;
  await act(async () => { t.mock.timers.tick(30); await tick(); });
  assert.equal(asked.length, after, 'nothing is asked once the update is no longer waiting');
});

test('panel: the buttons and toggles call the shell and show what it answers', island, async () => {
  let saved = { autoCheck: true, autoInstall: true };
  const shell = fakeShell({
    update_status: () => status({ ...saved, lastCheck: '2026-11-24T11:00:00Z' }),
    update_check: () => offer('available', saved),
    update_download: () => offer('downloading', { ...saved, progress: { downloaded: 0, total: 2000 } }),
    update_set_settings: (args) => { saved = { ...saved, ...args }; return offer('available', saved); },
    update_install: () => offer('installing', saved),
  });
  const { act, click, emit } = await panel(shell);
  const toggle = (id) => act(async () => { $(id).input.click(); await tick(); });
  assert.deepEqual([$('prefs-update-app').hidden, $('prefs-update-browser').hidden], [false, true]);
  assert.equal($('prefs-update-version').textContent, '0.6.0');
  assert.equal($('prefs-update-state').textContent, 'Not checked yet');
  assert.match($('prefs-update-checked').textContent, /^Last checked \d\d:\d\d:\d\d$/);
  assert.deepEqual([$('prefs-update-auto-check').checked, $('prefs-update-auto-check').disabled, $('prefs-update-auto-install').checked], [true, false, true]);
  assert.deepEqual([$('prefs-update-check').hidden, $('prefs-update-download').hidden, $('prefs-update-install').hidden], [false, true, true]);

  await click('prefs-update-check');
  assert.deepEqual(shell.calls.at(-1), ['update_check']);
  assert.equal($('prefs-update-state').textContent, 'Scranton 0.7.0 is available');
  assert.equal($('prefs-update-download').hidden, false);
  assert.deepEqual([$('prefs-update-notes-box').hidden, $('prefs-update-notes-title').textContent, $('prefs-update-notes').textContent],
    [false, 'Release notes of Scranton 0.7.0 - 2026-11-24', 'Faster start.']);

  await toggle('prefs-update-auto-check');
  assert.deepEqual(shell.calls.at(-1), ['update_set_settings', { autoCheck: false }]);
  assert.equal($('prefs-update-auto-check').checked, false);
  await toggle('prefs-update-auto-install');
  assert.deepEqual(shell.calls.at(-1), ['update_set_settings', { autoInstall: false }]);
  assert.deepEqual(saved, { autoCheck: false, autoInstall: false });

  await click('prefs-update-download');
  assert.deepEqual(shell.calls.at(-1), ['update_download']);
  assert.equal($('prefs-update-state').textContent, 'Downloading Scranton 0.7.0: 0%');
  assert.deepEqual([$('prefs-update-state').tone, $('prefs-update-check').disabled, $('prefs-update-download').hidden], ['busy', true, true]);

  await emit(offer('ready', saved));
  assert.equal($('prefs-update-state').textContent, 'Scranton 0.7.0 is ready to install');
  await click('update-ready-restart');
  assert.deepEqual(shell.calls.at(-1), ['update_install']);
  assert.equal($('prefs-update-state').textContent, 'Installing Scranton 0.7.0. Scranton restarts when it is done.');
  assert.deepEqual([$('prefs-update-install').disabled, $('update-ready').hidden], [true, true]);
});

test('panel: a refused command keeps the saved setting and says why; one command at a time', island, async () => {
  let release;
  const shell = fakeShell({
    update_status: status(),
    update_set_settings: () => { throw 'settings file is read-only'; },
    update_check: () => new Promise((r) => { release = () => r(offer('up_to_date')); }),
    update_install: () => { throw offer('ready', { busy: { running: 2, waitingForHuman: 0 } }); },
  });
  const { act, click, emit } = await panel(shell);
  await act(async () => { $('prefs-update-auto-install').input.click(); await tick(); });
  assert.equal($('prefs-update-auto-install').checked, true, 'back to what the shell has');
  assert.deepEqual([$('prefs-update-action').textContent, $('prefs-update-action').tone], ['The setting was not saved: settings file is read-only', 'error']);

  await click('prefs-update-check');
  assert.deepEqual([$('prefs-update-check').disabled, $('prefs-update-auto-check').disabled], [true, true], 'the controls wait for the answer');
  await click('prefs-update-check');
  assert.equal(shell.calls.filter(([n]) => n === 'update_check').length, 1);
  await act(async () => { release(); await tick(); });
  assert.equal($('prefs-update-state').textContent, 'Scranton is up to date');
  assert.equal($('prefs-update-action').textContent, '');

  await emit(offer('ready'));
  await click('prefs-update-install');
  assert.equal($('prefs-update-action').textContent, 'Not now: 2 runs active. Restart and update when the runs are done.');
  assert.deepEqual([$('prefs-update-install').disabled, $('prefs-update-busy').textContent], [true, 'Restart and update waits: 2 runs active']);
  assert.deepEqual(refusal({ busy: { running: 1, waitingForHuman: false } }), { status: null, busy: { running: 1, waitingForHuman: 0 }, message: '' });

  // the shell rejects a failed check with its error state: said once, in the state line
  const offline = fakeShell({ update_status: status(), update_check: () => { throw status({ state: 'error', error: 'Could not check for updates. Check your connection and try again.' }); } });
  const p = await panel(offline);
  await p.click('prefs-update-check');
  assert.deepEqual([$('prefs-update-state').textContent, $('prefs-update-state').tone], ['Update failed: Could not check for updates. Check your connection and try again.', 'error']);
  assert.equal($('prefs-update-action').textContent, '');
  assert.equal($('prefs-update-check').disabled, false, 'the next check can be asked for');
});

test('panel: unsupported installs get manual guidance, not a failed check', island, async () => {
  const shell = fakeShell({ update_status: status(), update_check: () => status({ state: 'unsupported' }) });
  const { click } = await panel(shell);
  await click('prefs-update-check');
  assert.match($('prefs-update-state').textContent, /Update manually from the releases page/);
  assert.equal($('prefs-update-state').tone, '');
  assert.equal($('prefs-update-action').textContent, '');
  assert.equal($('prefs-update-download').hidden, true);
  assert.equal($('prefs-update-install').hidden, true);
});

test('events: update-status re-renders whatever state it carries; a malformed payload is ignored', island, async () => {
  const shell = fakeShell({ update_status: status() });
  const { u, emit } = await panel(shell);
  assert.deepEqual(shell.listeners.map(([name]) => name), ['update-status']);
  for (const state of UPDATE_STATES) {
    await emit(offer(state, state === 'error' ? { error: 'timed out' } : {}));
    assert.equal(u.status().state, state);
    assert.equal($('prefs-update-state').textContent, stateLine(parseStatus(offer(state, state === 'error' ? { error: 'timed out' } : {}))).text, state);
    assert.equal($('update-ready').hidden, state !== 'ready', state);
  }
  await emit({ state: 'exploded' });
  await emit(null);
  assert.equal(u.status().state, 'error');
});

test('browser: no shell, no command; the page says how Scranton updates and links the releases', island, async () => {
  delete globalThis.__TAURI__;
  assert.equal(updaterApi(undefined), null);
  assert.equal(updaterApi({ core: {} }), null);
  const { u } = await panel(undefined);
  assert.equal(u.desktop, false);
  assert.deepEqual([$('prefs-update-browser').hidden, $('prefs-update-app').hidden, $('update-ready').hidden], [false, true, true]);
  assert.equal($('prefs-update-browser-text').textContent, 'Updates are installed by the desktop app; a source checkout updates with git pull.');
  assert.equal(BROWSER_TEXT, $('prefs-update-browser-text').textContent);
  const link = $('prefs-update-browser').el.querySelector('a');
  assert.equal(link.getAttribute('href'), RELEASES_URL);
  assert.equal(link.getAttribute('target'), '_blank');
  assert.match(link.getAttribute('rel'), /noopener/);
  assert.match(link.getAttribute('rel'), /noreferrer/);
  assert.equal(RELEASES_URL, 'https://github.com/ypuma/scranton/releases');

  // a desktop app from before the updater: the same text box, with what to do instead
  const old = fakeShell({ update_status: () => { throw 'Command update_status not found'; } });
  await panel(old);
  assert.deepEqual([$('prefs-update-app').hidden, $('prefs-update-browser').hidden], [true, false]);
  assert.equal($('prefs-update-browser-text').textContent, UNAVAILABLE_TEXT);
});

test('notes: plain text only, even with markup in them', island, async () => {
  assert.equal(plainNotes(SCRIPT_NOTES), 'Fixes:\n- <script>alert(1)</script> no longer runs\n\n- <img src=x onerror=alert(2)>');
  assert.equal(plainNotes('a\u0000b\u001Bc\u202Ed\te'), 'abcd\te');
  assert.equal(plainNotes('x'.repeat(9000)).length, 8000);
  assert.equal(notesOf(parseStatus(offer('up_to_date'))), null, 'no notes for a release that is not on offer');

  const shell = fakeShell({ update_status: offer('available', { available: { version: '0.7.0', notes: SCRIPT_NOTES, date: null } }) });
  await panel(shell);
  const notes = $('prefs-update-notes').el;
  assert.equal(notes.textContent, plainNotes(SCRIPT_NOTES), 'set as text, so the markup is shown and never parsed');
  assert.equal(notes.querySelector('script, img'), null, 'no element was made of it');
  assert.equal(notes.style.whiteSpace, 'pre-wrap');
  assert.equal($('prefs-update-notes-title').textContent, 'Release notes of Scranton 0.7.0');
  for (const f of ['js/update-store.js', '../src/settings/updates.jsx']) {
    assert.doesNotMatch(readFileSync(new URL(`../../visualizer/public/${f}`, import.meta.url), 'utf8'), /innerHTML|dangerouslySetInnerHTML|insertAdjacentHTML/, f);
  }
});

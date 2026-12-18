// The labels that name a key say Cmd on a Mac and Ctrl elsewhere; the handlers already take either modifier.
// navigator.platform is pinned per case because Node reports the host's own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isMac, shortcut } from '../../visualizer/public/js/platform.js';
import { createThread } from '../../visualizer/public/js/thread.js';
import { createSteering } from '../../visualizer/public/js/chat-steer.js';
import { createScope, parseProjects } from '../../visualizer/public/js/scope.js';
import { parseControl } from '../../visualizer/public/js/control.js';
import { reduceAll } from '../../visualizer/public/js/state.js';
import { installDom } from './fixtures/fake-dom.js';

const PUBLIC = new URL('../../visualizer/public/js/', import.meta.url);
// what each WebView reports; null: a page with no navigator at all
const PLATFORMS = { mac: ['MacIntel', 'Cmd'], windows: ['Win32', 'Ctrl'], linux: ['Linux x86_64', 'Ctrl'], none: [null, 'Ctrl'] };

function pin(platform) {
  const value = platform === null ? undefined : { platform };
  Object.defineProperty(globalThis, 'navigator', { value, configurable: true, writable: true });
}

function threadHint() {
  const $ = installDom();
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ runs: [] }) });
  const projects = parseProjects({ mode: 'registry', projects: [{ id: 'core', name: 'Core', workspace: 'C:\\code\\core', chats: [{ id: 'a', title: 'First', status: 'done', runs: 1 }] }] });
  const thread = createThread({
    scope: createScope({ project: 'core', chat: 'a' }),
    nav: { doc: () => projects, refresh() {}, newChat() {}, newProject() {}, rename() {} },
    control: { snapshot: () => ({ control: { enabled: true }, mode: 'live', gates: { alive: false, recovery: false } }), openRun() {}, startFollowUp: async () => ({ ok: true }) },
    onReplay() {},
    hasRun: () => true,
  });
  thread.activate();
  return thread.composer.snapshot().hint;
}

function steerBlock() {
  const $ = installDom();
  const runId = 'run-a';
  let seq = 0;
  const ev = (type, fields = {}) => ({ v: 1, seq: ++seq, ts: new Date(Date.UTC(2026, 10, 11, 12, 0, seq)).toISOString(), runId, type, ...fields });
  const state = reduceAll([
    ev('run_started', { request: 'Todo', workspace: 'C:\\ws', maxFailedCycles: 3 }),
    ev('instance_started', { id: 'dwight-m1', instanceId: 'dwight-m1', agent: 'dwight', milestoneId: 'm1' }),
    ev('agent_status', { agent: 'dwight', instanceId: 'dwight-m1', status: 'working', activity: 'Coding' }),
  ]);
  const control = parseControl({
    v: 1, enabled: true, workspace: 'C:\\ws', scenarios: ['happy'], lastExit: null, pendingHuman: null,
    run: { pid: 7, mode: 'run', request: 'Todo', workspace: 'C:\\ws', startedAt: '2026-11-11T12:00:00.000Z', runId },
  });
  const steering = createSteering({ getState: () => state, getControl: () => ({ control, mode: 'live', gates: { on: true, alive: true }, gone: false }) });
  const ids = { form: 'chat-form', to: 'chat-to', text: 'chat-text', count: 'chat-count', send: 'chat-send', block: 'chat-block', status: 'chat-status' };
  const composer = steering.mount({ ids });
  steering.update();
  assert.equal(steering.blocked(), '', 'a live instance can be messaged, so the block line shows the shortcut');
  return composer.snapshot().block;
}

// the Accounts drawer's copy fallback names the key too: accounts-drawer.test.js

test('shortcut names Cmd on a Mac only, and falls back to Ctrl when the page cannot tell', () => {
  for (const [name, [platform, mod]] of Object.entries(PLATFORMS)) {
    pin(platform);
    const nav = platform === null ? undefined : { platform };
    assert.equal(isMac(nav), mod === 'Cmd', name);
    assert.equal(shortcut('Enter', nav), `${mod}+Enter`, name);
  }
  assert.equal(shortcut('C', {}), 'Ctrl+C', 'a navigator without a platform');
  assert.equal(shortcut('C', { platform: 'iPhone' }), 'Ctrl+C', 'only a Mac WebView says Mac');
  pin('MacIntel');
  assert.equal(shortcut('C'), 'Cmd+C', 'the page\'s own navigator by default');
});

for (const [name, [platform, mod]] of Object.entries(PLATFORMS)) {
  test(`${name}: the Follow up hint and the steering composer name ${mod}`, () => {
    pin(platform);
    assert.equal(threadHint(), `Earlier turns of this chat are given to the team as context. ${mod}+Enter starts.`);
    assert.equal(steerBlock(), `${mod}+Enter sends`);
  });
}

test('no label in these modules spells a modifier key itself', () => {
  for (const file of ['thread.js', 'chat-steer.js', '../../src/accounts/accounts-drawer.jsx']) {
    const src = readFileSync(new URL(file, PUBLIC), 'utf8');
    assert.deepEqual(src.match(/['`][^'`\n]*\b(Ctrl|Cmd)\+[^'`\n]*/g), null, `${file} names the key through shortcut()`);
    assert.match(src, /import \{ shortcut \} from '(\.|\/js)\/platform\.js';/, file);
  }
});

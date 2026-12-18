// The view bar, the side panel and Settings: what is stored is parsed strictly, the Browser frames only a dev
// server on this computer, and the page keeps the controls the bar presses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parsePrefs, applyPrefs, parseParallel, parseRunDefaults, PREF_DEFAULTS } from '../../visualizer/public/js/prefs.js';
import { installTree } from './fixtures/tree-dom.js';
import { fakeStorage } from './fixtures/run-drawer.js';

const read = (file) => readFileSync(new URL(`../../visualizer/public/${file}`, import.meta.url), 'utf8');

// side-panel.js imports the store of control-panel.js, which needs no DOM until it is used
const { parsePreviewUrl, changedFiles, parseSide, createSidePanel } = await import('../../visualizer/public/js/side-panel.js');

test('prefs: anything stored that is no choice is the default; the monochrome defaults respect explicit overrides', () => {
  assert.deepEqual(parsePrefs(null), PREF_DEFAULTS);
  assert.deepEqual(parsePrefs('not json'), PREF_DEFAULTS);
  assert.deepEqual(parsePrefs('[1]'), PREF_DEFAULTS);
  assert.deepEqual(parsePrefs(JSON.stringify({ density: 'huge', motion: 'wild', color: 'yes' })), PREF_DEFAULTS);
  assert.deepEqual(parsePrefs(JSON.stringify({ density: 'compact', motion: 'off', color: false })), { density: 'compact', motion: 'off', color: false });
  const root = { dataset: {} };
  applyPrefs(root, PREF_DEFAULTS);
  assert.deepEqual(root.dataset, { motion: 'subtle', color: 'off' });
  applyPrefs(root, { density: 'airy', motion: 'subtle', color: false });
  assert.deepEqual(root.dataset, { density: 'airy', motion: 'subtle', color: 'off' });
  applyPrefs(root, { density: 'comfortable', motion: 'lively', color: true });
  assert.deepEqual(root.dataset, {}, 'an explicit choice restores full motion and status colours');
});

test('run defaults: only valid fields the human set; the host acknowledgement is never stored', () => {
  assert.deepEqual(parseRunDefaults(null), {});
  assert.deepEqual(parseRunDefaults(JSON.stringify({ maxParallel: 4, sandbox: 'docker' })), { maxParallel: 4, sandbox: 'docker' });
  assert.deepEqual(parseRunDefaults(JSON.stringify({ maxParallel: 0, sandbox: 'vm', trustedHost: true })), {});
  assert.deepEqual(parseRunDefaults(JSON.stringify({ maxParallel: 33 })), {});
  assert.deepEqual(parseRunDefaults(JSON.stringify({ sandbox: 'host', trustedHost: true })), { sandbox: 'host' });
  assert.deepEqual(parseRunDefaults(JSON.stringify({ sandbox: 'scranton' })), { sandbox: 'scranton' }, 'Scranton\'s own sandbox can be the default of this computer');
  assert.deepEqual([parseParallel('1'), parseParallel(' 32 '), parseParallel('0'), parseParallel('1.5'), parseParallel('-2'), parseParallel('')], [1, 32, null, null, null, null]);
  const form = read('js/run-form-store.js');
  assert.match(form, /const d = \{ \.\.\.executionDefaults\(control\), \.\.\.parseRunDefaults\(store\.get\(RUN_DEFAULTS_KEY\)\) \};/, 'the run form starts from them');
  assert.match(form, /if \(f\.sandbox !== 'host'\) f = \{ \.\.\.f, trusted: false \};/, 'and still never gives the acknowledgement');
});

test('Browser: only http on localhost or 127.0.0.1 is framed, never this app, a credential or another host', () => {
  assert.deepEqual(parsePreviewUrl('localhost:3000'), { url: 'http://localhost:3000/' });
  assert.deepEqual(parsePreviewUrl(' http://127.0.0.1:5173/app?x=1 '), { url: 'http://127.0.0.1:5173/app?x=1' });
  for (const bad of ['', 'example.com', 'https://localhost:3000', 'http://localhost.evil.test:3000', 'http://user:pw@localhost:3000', 'file:///c:/x.html',
    'javascript://localhost/%0aalert(1)', 'http://[::1]:3000', 'http://192.168.1.4:3000', 'http://']) {
    assert.ok(parsePreviewUrl(bad).error, `${bad} is refused`);
    assert.equal(parsePreviewUrl(bad).url, undefined);
  }
  assert.match(parsePreviewUrl('http://localhost:1725/', 'http://localhost:1725').error, /this app/);
  assert.deepEqual([parseSide('plan'), parseSide('browser'), parseSide('changes'), parseSide('run'), parseSide(null)], ['plan', 'browser', 'changes', null, null]);
});

test('Changes: each changed file once, by who touched it last; a file that was only read is no change', () => {
  const files = changedFiles([
    { id: 'dwight-m1', name: 'dwight-m1', files: [{ path: 'todo.js', kind: 'write', ts: '2026-11-08T12:00:01Z' }, { path: 'notes.md', kind: 'read', ts: '2026-11-08T12:00:00Z' }] },
    { id: 'dwight-m2', name: 'dwight-m2', files: [{ path: 'todo.js', kind: 'edit', ts: '2026-11-08T12:00:05Z' }, { path: 'cli.js', kind: 'write', ts: '2026-11-08T12:00:04Z' }] },
    { id: 'angela-m2', files: [] },
  ]);
  assert.deepEqual(files.map((f) => [f.path, f.kind, f.by]), [['cli.js', 'wrote', 'dwight-m2'], ['todo.js', 'edited', 'dwight-m2']]);
  assert.deepEqual(changedFiles(undefined), []);
});


test('page: the toolbar groups navigation and window actions, the frame is sandboxed, and the controls the bar presses stay in the page', () => {
  const html = read('index.html');
  assert.match(html, /<div class="workspace-toolbar">\s*<div class="island-contents" id="topbar-island"><\/div>\s*<div class="island-contents" id="viewbar-island"><\/div>\s*<\/div>/);
  const shellEnd = html.slice(html.indexOf('<div class="island-contents" id="rail-island">'), html.indexOf('<section id="settings-island"'));
  assert.match(shellEnd, /<div class="island-contents" id="rail-island"><\/div>\s*<div class="island-contents" id="side-island"><\/div>\s*<\/div>\s*$/);
  // the side panel is an island: its frame is sandboxed, and nothing loads until an address is opened
  const side = readFileSync(new URL('../../visualizer/src/side/side-panel.jsx', import.meta.url), 'utf8');
  assert.match(side, /\{b\.shown && <iframe className="browser-frame" id="browser-frame" title="Web preview" sandbox="allow-scripts allow-same-origin allow-forms" referrerPolicy="no-referrer"\s*src=\{b\.shown\}/,
    'no top navigation, no popups, and nothing loads until an address is opened');
  // the view bar is an island (viewbar-island.test.js draws it): its parts, in order, each pressed through its owner
  const bar = readFileSync(new URL('../../visualizer/src/viewbar/viewbar.jsx', import.meta.url), 'utf8');
  assert.deepEqual([...bar.matchAll(/<(?:Toggle|Dialog) (?:key=\{part\} )?part="?([a-z]+)"?/g)].map((m) => m[1]), ['chat', 'dash', 'think', 'agents', 'accounts', 'settings']);
  assert.match(bar, /\['plan', 'browser', 'changes'\]\.map\(\(part\) => <Toggle key=\{part\} part=\{part\}/);
  const viewbar = read('js/viewbar.js');
  // Chat and Dashboard press the chat header's switch (chat-head-store.js), which view-mode.js answers
  assert.match(viewbar, /viewbar\.on\('dash', \(\) => head\.press\('viewMode', 'dashboard'\)\);/);
  assert.match(read('js/view-mode.js'), /head\.on\('viewMode', \(next\) => set\(next\)\);/);
  // Agents, Accounts and the bell are handles of the top bar's store, pressed by the bar and by Settings
  assert.match(viewbar, /viewbar\.on\('agents', \(\) => topbar\.press\('agents'\)\);/);
  assert.match(viewbar, /viewbar\.on\('accounts', \(\) => topbar\.press\('accounts'\)\);/);
  assert.match(read('js/settings-page.js'), /toggleNotify: \(\) => topbar\.press\('bell'\),/);
  assert.match(html, /<section id="settings-island" aria-label="Settings"><\/section>/, 'Settings is an island');

  const css = read('styles.css');
  assert.match(css, /body\[data-side\] \.rail \{ display: none; \}/, 'one side panel at a time');
  assert.match(css, /:root\[data-motion="off"\] \*, :root\[data-motion="off"\] \*::before, :root\[data-motion="off"\] \*::after \{ animation: none !important; transition: none !important; \}/);
  assert.match(css, /:root\[data-color="off"\] \{ --ok: var\(--text\);/);
});

test('phone view bar keeps all nine accessible names with screen-reader labels, not visual ellipsis', async (t) => {
  const { installPage } = await import('./fixtures/page-dom.js');
  const timers = { setTimeout, setInterval };
  t.after(() => Object.assign(globalThis, timers));
  // the bar's buttons are drawn by its island (viewbar-island.test.js); the phone layout is the page's CSS
  installPage();
  const css = read('styles.css');
  const phone = css.match(/\/\* a phone has no width[^\n]*\n@media \(max-width: 600px\) \{[\s\S]*?\n\}/)?.[0] ?? '';
  const labelRule = phone.match(/\.bar-label \{([^}]+)\}/)?.[1] ?? '';
  assert.doesNotMatch(labelRule, /text-overflow:\s*ellipsis|display:\s*none|visibility:\s*hidden/,
    'no clipped visible names, and no removal from the accessibility tree');
  assert.match(labelRule, /position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;/);
  assert.match(labelRule, /overflow: hidden; clip-path: inset\(50%\); white-space: nowrap; border: 0;/);
  assert.match(phone, /\.viewbar \.bar-btn \{[^}]*flex: 1 1 0;[^}]*height: 100%;[^}]*min-height: 2\.5rem;/,
    'compact icons keep full bar-height targets even with the coarse-pointer height rule');
  assert.match(css, /:focus-visible \{ outline: 2px solid var\(--text\); outline-offset: 2px; \}/);
  assert.match(css.replace(phone, ''), /\.bar-label \{ font-size: 0\.6875rem; line-height: 1; font-weight: 500; white-space: nowrap; \}/,
    'desktop and tablet keep their descriptive labels');
});

test('plan: the planner\'s JSON message is read as a plan, anything else stays text; the board gives the plan in order', async () => {
  const { parsePlanText, planOf } = await import('../../visualizer/public/js/plan.js');
  const doc = { milestones: [
    { id: 'm1', dependsOn: [], title: 'Storage', description: 'Keep todos in a file.', acceptanceCriteria: ['add works', 'list works'] },
    { id: 'm2', dependsOn: ['m1'], title: 'CLI', description: '', acceptanceCriteria: [] },
  ] };
  const fence = '`'.repeat(3);
  const json = JSON.stringify(doc);
  for (const text of [`${fence}json\n${json}\n${fence}\n[PLAN_READY]`, `${fence}\n${json}\n${fence}`, json, `  ${JSON.stringify(doc, null, 2)}\n`]) {
    assert.deepEqual(parsePlanText(text).map((m) => [m.id, m.title, m.description, m.criteria, m.dependsOn]),
      [['m1', 'Storage', 'Keep todos in a file.', ['add works', 'list works'], []], ['m2', 'CLI', '', [], ['m1']]]);
  }
  for (const text of ['', 'I planned three milestones.', '{"milestones":[]}', '{"milestones":[{"id":"m1"}]}', '{"milestones": oops', '[1,2]', null]) {
    assert.equal(parsePlanText(text), null, String(text));
  }

  const board = { columns: [
    { id: 'todo', cards: [{ id: 'm10', title: 'Ten', description: 'd10', criteria: [], state: 'waiting', note: 'after m2' }] },
    { id: 'done', cards: [{ id: 'm2', title: 'Two', description: 'd2', criteria: ['c'], state: 'passed' }, { id: 'm1', title: 'One', state: 'passed' }] },
  ] };
  assert.deepEqual(planOf(board).map((m) => [m.id, m.column, m.state, m.description, m.criteria, m.note]),
    [['m1', 'done', 'passed', '', [], ''], ['m2', 'done', 'passed', 'd2', ['c'], ''], ['m10', 'todo', 'waiting', 'd10', [], 'after m2']], 'm10 comes after m2: the ids sort as numbers');
  assert.deepEqual(planOf(null), []);

  // the adapter hands the plan to the view; the view itself stays engine neutral and parses nothing
  assert.doesNotMatch(read('js/plan.js'), /\bdocument\b|createElement/, 'parsing touches no DOM');
  assert.match(read('js/chat-adapter-team.js'), /plan: parsePlanText\(body\.text\)/);
  assert.doesNotMatch(read('js/chat-view.js'), /parsePlanText|plan\.jsx/);
  assert.match(read('styles.css'), /\.md pre code \{[^}]*white-space: pre-wrap; overflow-wrap: anywhere; \}/, 'a long line of code wraps instead of scrolling sideways');
  // "Read the plan" beside the board: shown while the side panel has a plan (onPlan), in the work column island
  assert.match(readFileSync(new URL('../../visualizer/src/dash/dash-main.jsx', import.meta.url), 'utf8'), /<button type="button" className="btn btn-small btn-quiet section-action" id="board-plan" aria-controls="side-panel" hidden=\{!b\.plan\} onClick=\{\(\) => actions\.openPlan\(\)\}>Read the plan<\/button>/);
  assert.match(read('js/side-panel.js'), /onPlan\?\.\(items\.length > 0\);/);
});


test('preview respects loopback aliases, reloads exact URLs, stops and scopes the address to one project', () => {
  installTree();
  globalThis.localStorage = fakeStorage();
  assert.match(parsePreviewUrl('http://127.0.0.1:1725/', 'http://localhost:1725').error, /this app/);
  const side = createSidePanel();
  const preview = () => side.snapshot().browser;
  side.project('first');
  side.input('localhost:3000/page?q=1#test');
  side.submit();
  assert.equal(preview().shown, 'http://localhost:3000/page?q=1#test');
  side.submit();
  assert.equal(preview().reload, 1);
  side.project('second');
  assert.equal(preview().url, '');
  assert.equal(preview().shown, '');
  side.project('first');
  assert.equal(preview().url, 'http://localhost:3000/page');
  assert.equal(preview().shown, '');
  side.submit();
  side.stop();
  assert.equal(preview().shown, '');
  assert.equal(preview().url, 'http://localhost:3000/page');
  assert.equal(side.snapshot().focus.to, 'browser-url');
});

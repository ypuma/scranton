// The New project dialog's folder picker: the desktop app's Tauri dialog plugin fills the Folder field with the exact
// path chosen; a browser keeps typing the path by hand. Nothing is created until Create project is pressed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createNav } from '../../visualizer/public/js/nav.js';
import { installDom } from './fixtures/fake-dom.js';
import { fakeStorage } from './fixtures/run-drawer.js';

const PUBLIC = fileURLToPath(new URL('../../visualizer/public/', import.meta.url));
const PROJECTS = { mode: 'registry', maxConcurrentRuns: 4, running: 0, projects: [{ id: 'core', name: 'Core', workspace: 'C:\\work\\core', chats: [] }] };
const tick = () => new Promise((r) => setTimeout(r, 10));

// picker: undefined = a browser (no Tauri); otherwise the invoke the page sees, as globalThis.__TAURI__.core.invoke.
async function harness({ picker, narrow = false, navigate = () => {} } = {}) {
  const $ = installDom();
  Object.assign(globalThis.document, { querySelector: () => null, addEventListener() {} });
  globalThis.matchMedia = () => ({ matches: narrow, addEventListener() {} });
  globalThis.localStorage = fakeStorage();
  if (picker) globalThis.__TAURI__ = { core: { invoke: picker } };
  else delete globalThis.__TAURI__;
  const posts = [];
  globalThis.fetch = async (url, opts = {}) => {
    if (opts.method === 'POST') {
      posts.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, status: 201, json: async () => ({ project: { id: 'app' } }) };
    }
    return { ok: true, status: 200, json: async () => structuredClone(PROJECTS) };
  };
  const nav = createNav({ getScope: () => null, navigate, openRun() {}, announce() {} });
  // refresh, not start: start also polls every 3 s, which would keep the test process alive
  await nav.refresh();
  nav.newProject();
  // the dialog as the island draws it (form-dialog-store.js); the island has its own tests
  const d = {
    get open() { return nav.dialog.snapshot().open; },
    get f() { return nav.dialog.snapshot().fields; },
    get note() { return nav.dialog.snapshot().note; },
    get invalid() { return nav.dialog.snapshot().invalid; },
    get error() { return nav.dialog.snapshot().error; },
    get focus() { return nav.dialog.snapshot().focus.to; },
    get browse() { return nav.dialog.snapshot().browse; },
    // Create project waits for a submit or the picker on its way
    get submitDisabled() { const x = nav.dialog.snapshot(); return x.busy || x.waiting; },
    // the create option only means something for a folder
    get createDisabled() { return !nav.dialog.snapshot().fields.folder.trim(); },
    set: (name, value) => nav.dialog.setField(name, value),
    submit: () => nav.dialog.submit(),
    cancel: () => nav.dialog.close(),
  };
  return { $, nav, posts, d, browse: () => nav.browse() };
}

// an invoke whose answers the test hands out one by one
function heldPicker() {
  const calls = [];
  const invoke = (cmd, args) => new Promise((resolve, reject) => calls.push({ cmd, args, resolve, reject }));
  return { invoke, calls };
}

test('a chosen folder fills the field with the exact path and enables the create option; nothing is posted', async () => {
  const p = heldPicker();
  const h = await harness({ picker: p.invoke });
  assert.equal(h.d.note.text, '', 'the desktop app needs no note');
  h.d.set('name', 'App');
  assert.equal(h.d.createDisabled, true, 'no folder yet');
  const done = h.browse();
  assert.equal(p.calls.length, 1);
  assert.equal(p.calls[0].cmd, 'plugin:dialog|open');
  assert.deepEqual(p.calls[0].args, { options: { directory: true, multiple: false, title: 'Choose project folder' } });
  p.calls[0].resolve('D:\\code\\My App ');
  await done;
  assert.equal(h.d.f.folder, 'D:\\code\\My App ', 'the path as the picker gave it');
  assert.equal(h.d.createDisabled, false);
  assert.equal(h.d.createDisabled, false);
  assert.equal(h.d.submitDisabled, false);
  assert.equal(h.d.note.text, '');
  assert.equal(h.d.focus, 'folder');
  assert.equal(h.d.open, true, 'still open: the user creates it');
  assert.deepEqual(h.posts, []);
  await h.d.submit();
  assert.deepEqual(h.posts, [{ url: '/api/projects', body: { name: 'App', workspace: 'D:\\code\\My App', create: true } }]);
});

test('a typed absolute path is where the picker starts', async () => {
  const p = heldPicker();
  const h = await harness({ picker: p.invoke });
  h.d.set('folder', '  C:\\work\\old  ');
  h.browse();
  assert.equal(p.calls[0].args.options.defaultPath, 'C:\\work\\old');
  p.calls[0].resolve(null);
  await tick();
  h.d.set('folder', 'relative\\dir');
  h.browse();
  assert.equal('defaultPath' in p.calls[1].args.options, false, 'a relative path is no starting point');
});

test('a cancelled picker leaves every field as it was', async () => {
  const p = heldPicker();
  const h = await harness({ picker: p.invoke });
  h.d.set('name', 'Kept');
  h.d.set('folder', 'C:\\typed');
  h.d.set('create', false);
  const done = h.browse();
  p.calls[0].resolve(null);
  await done;
  assert.equal(h.d.f.name, 'Kept');
  assert.equal(h.d.f.folder, 'C:\\typed');
  assert.equal(h.d.f.create, false);
  assert.equal(h.d.note.text, '');
  assert.equal(h.d.submitDisabled, false);
  assert.equal(h.d.browse.enabled, true);
  assert.equal(h.d.focus, 'browse');
});

test('a picker that fails says why inline, and the typed path still creates the project', async () => {
  const p = heldPicker();
  const h = await harness({ picker: p.invoke });
  const done = h.browse();
  p.calls[0].reject('dialog.open not allowed');
  await done;
  assert.equal(h.d.note.tone, 'error');
  assert.match(h.d.note.text, /did not open \(dialog\.open not allowed\)\. Type the absolute path instead\./);
  assert.equal(h.d.f.folder, '');
  assert.equal(h.d.submitDisabled, false);
  h.d.set('name', 'Typed');
  h.d.set('folder', 'C:\\typed\\app');
  await h.d.submit();
  assert.deepEqual(h.posts.map((x) => x.body), [{ name: 'Typed', workspace: 'C:\\typed\\app', create: true }]);
});

test('in a browser the button is unavailable, explains itself, and never invents a path', async () => {
  const h = await harness();
  assert.equal(h.d.browse.enabled, false);
  assert.match(h.d.browse.title, /desktop app/);
  assert.equal(h.d.note.text, 'Browse works in the Scranton desktop app. In a browser, type or paste the absolute path.', 'said in the dialog, not only in a tooltip');
  await h.browse();
  assert.match(h.d.note.text, /needs the Scranton desktop app\. Type the absolute path instead\./);
  assert.equal(h.d.f.folder, '');
  h.d.set('name', 'Default');
  await h.d.submit();
  assert.deepEqual(h.posts.map((x) => x.body), [{ name: 'Default' }], 'an empty folder still means the default projects folder');
});

test('while the picker is up a second click opens nothing and Create project waits', async () => {
  const p = heldPicker();
  const h = await harness({ picker: p.invoke });
  h.d.set('name', 'App');
  const done = h.browse();
  assert.equal(h.d.submitDisabled, true);
  assert.equal(h.d.browse.enabled, false);
  assert.equal(h.d.note.tone, 'busy');
  await h.browse();
  assert.equal(p.calls.length, 1, 'one picker at a time');
  await h.d.submit();
  assert.deepEqual(h.posts, [], 'no submit while picking');
  p.calls[0].resolve('C:\\picked');
  await done;
  assert.equal(h.d.submitDisabled, false);
  const again = h.browse();
  assert.equal(p.calls.length, 2, 'the picker opens again once the first one answered');
  p.calls[1].resolve(null);
  await again;
});

test('an answer that arrives after the dialog closed, or was opened again, is ignored', async () => {
  const p = heldPicker();
  const h = await harness({ picker: p.invoke });
  const first = h.browse();
  h.d.cancel();
  assert.equal(h.d.open, false);
  h.nav.newProject();
  h.d.set('name', 'Fresh');
  h.d.set('folder', 'C:\\fresh');
  assert.equal(h.d.submitDisabled, false, 'the reopened dialog is not stuck on the old picker');
  assert.equal(h.d.browse.enabled, true);
  p.calls[0].resolve('C:\\stale');
  await first;
  assert.equal(h.d.f.folder, 'C:\\fresh');
  assert.equal(h.d.note.text, '');
  const second = h.browse();
  assert.equal(p.calls.length, 2);
  p.calls[1].resolve('C:\\current');
  await second;
  assert.equal(h.d.f.folder, 'C:\\current');
});

test('a path longer than the field takes is refused, not cut to another folder', async () => {
  const p = heldPicker();
  const h = await harness({ picker: p.invoke });
  h.d.set('folder', 'C:\\typed');
  const long = `C:\\${'a'.repeat(1030)}`;
  const done = h.browse();
  p.calls[0].resolve(long);
  await done;
  assert.equal(h.d.f.folder, 'C:\\typed');
  assert.equal(h.d.note.tone, 'error');
  assert.match(h.d.note.text, /has 1033 characters; at most 1024 fit/);
  const exact = `C:\\${'b'.repeat(1021)}`;
  const ok = h.browse();
  p.calls[1].resolve(exact);
  await ok;
  assert.equal(h.d.f.folder, exact, '1024 characters still fit');
});

test('a chosen folder clears the folder error of the last submit', async () => {
  const p = heldPicker();
  const h = await harness({ picker: p.invoke });
  h.d.set('name', 'App');
  h.d.set('folder', 'relative');
  await h.d.submit();
  assert.equal(h.d.invalid, 'folder');
  assert.notEqual(h.d.error, '');
  const done = h.browse();
  p.calls[0].resolve('C:\\abs');
  await done;
  assert.equal(h.d.invalid, null);
  assert.equal(h.d.error, '');
  assert.deepEqual(h.posts, []);
});

test('the Browse button sits beside the folder field and its feedback is announced', () => {
  const view = readFileSync(path.join(PUBLIC, '..', 'src', 'nav', 'form-dialog.jsx'), 'utf8');
  assert.match(view, /<TextInput id="p-folder"[\s\S]*?aria-describedby="p-folder-hint p-browse-status"[^>]*\/>\s*<Button id="p-browse"/);
  assert.match(view, /<StatusLine id="p-browse-status"/, 'its feedback is a polite status line');
  const js = readFileSync(path.join(PUBLIC, 'js', 'nav.js'), 'utf8');
  assert.doesNotMatch(js, /webkitdirectory/);
});

test('a project created during an old poll becomes visible immediately and closes the mobile overlay', async () => {
  const destinations = [];
  const { nav, d, $ } = await harness({ narrow: true, navigate: (target) => destinations.push(target) });
  const reply = (v) => ({ ok: true, status: 200, json: async () => structuredClone(v) });
  const app = { id: 'app', name: 'App', workspace: '/test/app', chats: [] };
  let release, reads = 0;
  globalThis.fetch = async (url, opts = {}) => {
    if (opts.method === 'POST') return reply({ project: app });
    if (++reads === 1) return new Promise((resolve) => { release = () => resolve(reply(PROJECTS)); });
    return reply({ ...PROJECTS, projects: [...PROJECTS.projects, app] });
  };
  nav.topbar.press('nav');
  const stale = nav.refresh();
  d.set('name', 'App');
  const created = d.submit();
  await tick();
  const shown = nav.doc().projects.some((p) => p.id === app.id);
  release();
  await Promise.all([stale, created]);
  assert.equal(shown, true, 'the completed mutation does not wait on an older GET');
  assert.equal(reads, 2);
  assert.deepEqual(destinations, [{ project: app.id, chat: null }]);
  assert.equal(nav.doc().projects.at(-1).id, app.id);
  assert.equal($('main-col').inert, false);
});

test('a removed project redirects focus through the logical focus target', async () => {
  const { nav, d } = await harness();
  d.cancel();
  nav.view.act.row('remove', 'project', { project: 'core' });
  await d.submit();
  assert.equal(nav.view.snapshot().focus.to, 'project-new');
});

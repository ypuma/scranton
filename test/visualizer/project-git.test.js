import test from 'node:test';
import assert from 'node:assert/strict';
import { createGitStore } from '../../visualizer/public/js/git-store.js';
import { loadIsland, islandsSkip, host } from './fixtures/islands.js';

test('late Git results never populate a different project', async () => {
  let finish;
  const store = createGitStore((url) => url.includes('/first/')
    ? new Promise((resolve) => { finish = resolve; })
    : Promise.resolve({ ok: true, data: { repository: false } }));
  const first = store.open('first');
  await store.open('second');
  finish({ ok: true, data: { repository: true, files: [] } });
  await first;
  assert.equal(store.snapshot().project, 'second');
  assert.equal(store.snapshot().status.repository, false);
  assert.equal(store.snapshot().busy, '');
});

test('Git drawer stages a file, commits it, opens its patch and asks about that hash', { skip: islandsSkip }, async () => {
  const { act, mountGit } = await loadIsland('git/index.jsx');
  const id = 'a'.repeat(40), calls = [];
  let files = [{ worktree: '?', index: '?', path: 'example.txt' }], commits = [];
  const store = createGitStore(async (url, { action, args }) => {
    calls.push({ url, action, args });
    let data;
    switch (action) {
      case 'status': data = { repository: true, files, branch: 'main' }; break;
      case 'log': data = { commits, next: null }; break;
      case 'stage': files = [{ index: 'A', worktree: ' ', path: args[0] }]; data = { text: 'Changes staged.' }; break;
      case 'commit': files = []; commits = [{ id, date: '2026-01-01', author: 'A', subject: args[0] }]; data = { text: 'Committed.' }; break;
      case 'show': data = { id, text: '+<example>' }; break;
      case 'ask': data = { id, text: 'It adds example.txt.' }; break;
      default: throw Error('Unexpected Git action');
    }
    return { ok: true, data };
  });
  const button = (label) => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === label);
  const click = async (label) => { assert.ok(button(label), label); await act(async () => button(label).click()); };
  const launcher = document.createElement('button');
  launcher.textContent = 'Open Git';
  document.body.append(launcher);
  launcher.focus();
  let mount;
  await act(async () => { mount = mountGit(host('git'), { store }); await store.open('sample'); });
  await click('Stage');
  await act(async () => store.setMessage('Add example'));
  await click('Commit staged changes');
  assert.equal(store.snapshot().message, '');
  await click(id.slice(0, 10));
  assert.equal(document.querySelector('pre').textContent, '+<example>');
  await act(async () => store.setQuestion('What changed?'));
  await click('Ask about commit');
  assert.equal(store.snapshot().answer, 'It adds example.txt.');
  assert.deepEqual(calls.at(-1), { url: '/api/projects/sample/git', action: 'ask', args: [id, 'What changed?'] });
  await act(async () => store.close());
  await act(async () => mount.unmount());
  launcher.remove();
});

const file = (path, index, worktree) => ({ path, index, worktree });
const response = data => ({ ok: true, data });
const history = { commits: [], next: null };
const staged = (snapshot = 'a'.repeat(64), files = [file('a', 'M', ' ')]) =>
  ({ repository: true, files, branch: 'main', snapshot });

test('all staged files stay reachable with partial, conflicted and filtered changes', async () => {
  const calls = [];
  const files = Array.from({ length: 60 }, (_, i) => file('work-' + i, ' ', 'M'));
  files.push(file('late', 'A', ' '), file('both', 'M', 'M'), file('first-conflict', 'A', 'A'), file('second-conflict', 'D', 'D'));
  const store = createGitStore(async (_, { action }) => {
    calls.push(action);
    return response(action === 'status' ? staged(undefined, files) : history);
  });
  await store.open('first');
  const sections = () => store.snapshot().groups;
  assert.equal(sections().staged.count, 2);
  assert.deepEqual(sections().staged.rows.map(row => row.path), ['late', 'both']);
  assert.equal(sections().conflicts.count, 2);
  assert.equal(sections().unstaged.count, 61);
  assert.equal(sections().unstaged.rows.length, 50);
  store.moreFiles('unstaged');
  assert.equal(sections().unstaged.rows.length, 61);
  store.filter('BOTH');
  assert.equal(sections().staged.rows.length, 1);
  assert.equal(sections().staged.count, 2);
  assert.equal(sections().unstaged.rows[0].path, 'both');
  assert.equal(sections().conflicts.count, 2);
  store.setMessage('Resolve');
  await store.change('commit', 'Resolve');
  assert.deepEqual(calls, ['status', 'log'], 'filtering cannot enable Commit');
});

test('stale or failed changes refresh the index, forget old diffs, and preserve the draft and failure', async () => {
  const calls = [], original = staged(), updated = staged('b'.repeat(64));
  let status = original, statusFails = false;
  const store = createGitStore(async (_, body) => {
    calls.push(body);
    if (body.action === 'status') return statusFails ? { ok: false, error: 'Offline' } : response(status);
    if (body.action === 'log') return response(history);
    if (body.action === 'diff') return response({ text: 'first', snapshot: status.snapshot });
    if (body.action === 'commit') {
      status = updated;
      return { ok: false, data: { error: 'A hook restaged a file.' } };
    }
    throw Error('Unexpected request');
  });
  await store.open('p');
  await store.inspect();
  store.setMessage('Draft');
  await store.change('commit', 'Draft');
  assert.deepEqual(calls.find(c => c.action === 'commit').args, ['Draft', original.snapshot]);
  assert.equal(store.snapshot().status.snapshot, updated.snapshot);
  assert.equal(store.snapshot().detail, null);
  assert.equal(store.snapshot().message, 'Draft');
  assert.match(store.snapshot().error, /hook restaged/);
  statusFails = true;
  await store.refresh();
  assert.equal(store.snapshot().stale, true);
  assert.equal(store.snapshot().status.snapshot, updated.snapshot);
  assert.equal(store.snapshot().canCommit, false);
  assert.match(store.snapshot().error, /Offline/);
  store.close();
  await store.open('another');
  assert.equal(store.snapshot().message, '');
  await store.open('p');
  assert.equal(store.snapshot().message, 'Draft');
  store.projects(null);
  assert.equal(store.snapshot().project, 'p');
  store.projects({ projects: [] });
  assert.equal(store.snapshot().project, null);
  await store.open('p');
  assert.equal(store.snapshot().message, '');
});

test('the most recent diff wins, including after a changed index or a failed refresh', async () => {
  const before = staged(), after = staged('b'.repeat(64));
  let status = before, finish;
  const store = createGitStore(async (_, { action, args }) => {
    if (action === 'status') return response(status);
    if (action === 'log') return response(history);
    if (action === 'diff' && args[1] === 'old') return new Promise(resolve => { finish = resolve; });
    if (action === 'diff') return response({ text: args.join(' '), snapshot: after.snapshot });
  });
  await store.open('p');
  const pending = store.diff('staged', 'old');
  status = after;
  await store.diff('staged', 'recent');
  finish(response({ text: 'stale response', snapshot: before.snapshot }));
  await pending;
  assert.equal(store.snapshot().detail.text, 'staged recent');
  assert.equal(store.snapshot().status.snapshot, after.snapshot);
  status = before;
  await store.refresh();
  await store.diff('staged', 'changed');
  assert.equal(store.snapshot().detail, null, 'never present a diff for a different version');
  assert.match(store.snapshot().error, /changed/i);
});

test('pending commits cannot be repeated by reopening the drawer or affect another project', async () => {
  let commits = 0, finish;
  const store = createGitStore(async (_, { action }) => {
    if (action === 'commit') {
      commits++;
      return new Promise(resolve => { finish = resolve; });
    }
    return response(action === 'status' ? staged() : history);
  });
  await store.open('p');
  store.setMessage('Only once');
  const first = store.change('commit', 'Only once');
  store.close();
  const next = store.open('p');
  const repeated = store.change('commit', 'Only once');
  finish(response({ text: 'Committed.' }));
  await Promise.all([first, next, repeated]);
  assert.equal(commits, 1);
  assert.equal(store.snapshot().message, '');
  assert.equal(store.snapshot().busy, '');
  assert.equal(store.snapshot().status.repository, true);
});

test('drawer displays real staged totals and makes invisible characters visible without sending a different path', { skip: islandsSkip }, async () => {
  const { act, mountGit } = await loadIsland('git/index.jsx');
  const name = 'preview\u202e.ts\n file';
  const files = [...Array.from({ length: 51 }, (_, i) => file('early-' + i, '?', '?')), file(name, 'A', ' '), file('conflict', 'U', 'U')];
  let changed = null;
  const store = createGitStore(async (_, { action, args }) => {
    if (action === 'unstage') { changed = args; return response({ text: 'Removed' }); }
    return response(action === 'status' ? staged(undefined, files) : history);
  });
  const launcher = document.createElement('button');
  launcher.textContent = 'Open Git';
  document.body.append(launcher);
  launcher.focus();
  let mount;
  await act(async () => { mount = mountGit(host('git-groups'), { store }); await store.open('sample'); });
  const button = label => [...document.querySelectorAll('button')].find(b => b.textContent.trim() === label);
  const drawer = document.getElementById('git-dialog') ?? document.body;
  assert.ok(button('Unstage'));
  assert.ok(drawer.textContent.includes('1 staged'));
  assert.match(drawer.textContent, /conflict/i);
  assert.equal(drawer.textContent.includes('\u202e'), false);
  assert.match(drawer.textContent, /\\u202e/i);
  await act(async () => store.setMessage('Conflict test'));
  assert.ok(button('Commit staged changes').disabled || button('Commit staged changes').getAttribute('aria-disabled') === 'true');
  await act(async () => button('Unstage').click());
  assert.deepEqual(changed, [name]);
  await act(async () => store.close());
  await act(async () => mount.unmount());
  launcher.remove();
});

test('a failed attempt cannot turn into a different commit on an impatient second press', async () => {
  let index = staged(), count = 0;
  const store = createGitStore(async (_, { action }) => {
    if (action === 'status') return response(index);
    if (action === 'log') return response(history);
    if (action === 'diff') return response({ text: '+new', snapshot: index.snapshot });
    if (action === 'commit') {
      count++;
      index = staged('b'.repeat(64));
      return { ok: false, data: { error: 'The index changed.' } };
    }
  });
  await store.open('p');
  store.setMessage('Only the first set');
  await store.change('commit', store.snapshot().message);
  await store.change('commit', store.snapshot().message);
  assert.equal(count, 1);
  assert.equal(store.snapshot().canCommit, false);
  assert.equal(store.snapshot().reviewNeeded, true);
  store.close(); await store.open('p');
  assert.equal(store.snapshot().canCommit, false);
  await store.diff('staged', 'a');
  assert.equal(store.snapshot().canCommit, false, 'one file is not the whole operation');
  await store.inspect();
  assert.equal(store.snapshot().canCommit, true);
});

test('back dismisses a pending Git question and ignores its eventual answer', async () => {
  const id = 'a'.repeat(40);
  let finish, questionSignal;
  const store = createGitStore(async (_, { action }, signal) => {
    if (action === 'status') return response(staged());
    if (action === 'show') return response({ id, text: 'commit ' + id });
    if (action === 'ask') {
      questionSignal = signal;
      return new Promise(resolve => { finish = resolve; });
    }
    return response(history);
  });
  await store.open('p'); await store.inspect(id);
  store.setQuestion('What happened?');
  const asking = store.ask();
  store.back();
  assert.equal(questionSignal.aborted, true);
  assert.equal(store.snapshot().busy, '');
  finish(response({ id, text: 'Late answer' }));
  await asking;
  assert.equal(store.snapshot().answer, '');
  assert.equal(store.snapshot().detail, null);
});

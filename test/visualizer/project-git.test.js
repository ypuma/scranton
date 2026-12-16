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
  await act(async () => { mountGit(host('git'), { store }); await store.open('sample'); });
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
});

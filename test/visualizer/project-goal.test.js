import test from 'node:test';
import assert from 'node:assert/strict';
import { createGoalStore, goalChecks } from '../../visualizer/public/js/goal-store.js';
import { parseProjects, sidebarModel } from '../../visualizer/public/js/scope.js';
import { loadIsland, islandsSkip, host } from './fixtures/islands.js';

const goal = {
  objective: 'Quote <fields> in CSV', projectId: 'csv', chatId: 'chat', status: 'paused', runId: 'second', attempts: 2,
  budget: { used: 1280, limit: 2000, remaining: 720, missing: 1 }, historyMissing: 0,
  history: [{ runId: 'first', number: 1, status: 'aborted', tokens: 1000, calls: 5 }, { runId: 'second', number: 2, status: 'failed', tokens: 280, calls: 2 }],
  milestones: [{ id: 'm1', status: 'interrupted', title: 'Export', openChecks: { angela: [{ id: 'quotes', status: 'failed', evidence: 'Empty field' }] } }],
  pause: { kind: 'uncertain_tool', reason: 'Command interrupted', needed: 'Inspect the checkout' },
  continueCommand: 'scranton goal resume --project csv --acknowledge-uncertain',
  expectedTests: [{ id: 'escape', name: 'handles a comma' }, { id: 'empty', name: 'handles an empty cell' }],
  finalQA: { runId: 'second', keyword: 'BLOCKED', checks: [
    { id: 'manual', status: 'passed', inspection: true, evidence: 'Read the export module' },
    { id: 'escape', status: 'blocked', evidence: 'Arithmetic passed', testName: 'handles a comma', testMatched: false,
      testRun: 1, testResult: { runId: 'second', seq: 42, status: 'ok', exitCode: 0, truncated: true, tests: { total: 1, passed: 1 } } },
  ] }
};
const preview = { ...goal, totals: { restore: 1, remove: 0, changed: 1, blocked: 0, unrestorable: 0 }, attempts: [
  { number: 2, runId: 'second', status: 'conflicts', blockedBy: [], files: [{ path: 'export.js', action: 'changed', reason: 'File differs from what the run wrote.' }] },
  { number: 1, runId: 'first', status: 'missing', blockedBy: [], files: [], reason: 'The recorded backup is no longer available.' },
] };
const project = { id: 'csv', name: 'Exports', goalChatId: 'chat', chats: [{ id: 'chat', status: 'stopped' }] };

test('only a valid project goal appears in the sidebar and missing expectations stay visible', () => {
  const projects = [project, { ...project, id: 'empty', goalChatId: 'unknown' }];
  const sidebar = sidebarModel(parseProjects({ mode: 'registry', projects }));
  assert.deepEqual(sidebar.projects.map(p => p.goalChatId), ['chat', undefined]);
  const { open, passed } = goalChecks(goal);
  assert.deepEqual(open.map(c => c.id), ['quotes', 'escape', 'empty']);
  assert.deepEqual(passed.map(c => c.id), ['manual']);
});

test('preview is explicit and bound to the exact attempt, with no stale results after switching or removing a project', async () => {
  const slow = Promise.withResolvers();
  let requests = 0, runId = 'second';
  const store = createGoalStore(async url => {
    requests++;
    if (url.includes('/old/')) return slow.promise;
    return url.endsWith('/undo-preview') ? { preview } : { goal: { ...goal, runId } };
  });
  const first = store.open({ id: 'old' });
  await store.open(project);
  slow.resolve({ goal: null });
  await first;
  assert.equal(requests, 2);
  assert.equal(store.snapshot().goal.objective, goal.objective);
  assert.equal(store.snapshot().preview, null);
  await store.preview();
  assert.equal(store.snapshot().preview.attempts.length, 2);
  runId = 'third';
  await store.projects({ projects: [project] });
  assert.equal(store.snapshot().preview, null);
  await store.preview();
  assert.match(store.snapshot().error, /changed/i);
  assert.equal(store.snapshot().preview, null);
  store.projects({ projects: [] });
  assert.equal(store.snapshot().project, null);
});

test('a sidebar refresh keeps a preview error visible, and sibling activity invalidates file comparisons', async () => {
  let blocked = true, attempts = 0;
  const store = createGoalStore(async url => {
    if (!url.endsWith('undo-preview')) return { goal };
    attempts++;
    if (blocked) throw Error('Recover the other chat');
    return { preview };
  });
  const poll = status => store.projects({ projects: [{ ...project, chats: [...project.chats, { id: 'sibling', status }] }] });
  await store.open(project);
  await store.preview();
  await store.projects({ projects: [project] });
  assert.equal(store.snapshot().error, 'Recover the other chat');
  blocked = false;
  await store.preview();
  assert.ok(store.snapshot().preview);
  assert.equal(store.snapshot().error, '');
  await poll('running');
  assert.equal(store.snapshot().preview, null);
  assert.equal(store.snapshot().projectBusy, true);
  await store.preview();
  assert.equal(attempts, 2);
  await poll('done');
  assert.equal(store.snapshot().projectBusy, false);
  assert.equal(store.snapshot().preview, null);
});

test('a late file comparison cannot reopen a preview after another chat starts', async () => {
  const late = Promise.withResolvers();
  const store = createGoalStore(async url => url.endsWith('undo-preview') ? late.promise : { goal });
  await store.open(project);
  const loading = store.preview();
  store.projects({ projects: [{ ...project, chats: [...project.chats, { id: 'another', status: 'needs_human' }] }] });
  late.resolve({ preview });
  await loading;
  assert.equal(store.snapshot().preview, null);
  assert.equal(store.snapshot().busy, '');
});

test('goal drawer shows evidence, recovery and reverse undo without a write action', { skip: islandsSkip }, async () => {
  const { act, mountGoal } = await loadIsland('goal/index.jsx');
  const shown = structuredClone(goal);
  shown.finalQA.checks.push(
    { id: 'headers', status: 'blocked', evidence: 'Ambiguous output', testName: 'exports headers', testMatched: false,
      testRun: 2, testResult: { runId: 'second', seq: 46, status: 'ok', exitCode: 0, testReport: 'untyped', tests: { total: 3, passed: 3 } } },
    { id: 'sample', status: 'passed', evidence: 'Returns a row',
      testRun: 3, testResult: { runId: 'second', seq: 49, status: 'ok', exitCode: 0 } },
  );
  const urls = [];
  const store = createGoalStore(async url => {
    urls.push(url);
    return url.endsWith('/undo-preview') ? { preview } : { goal: shown };
  });
  const text = () => document.body.textContent;
  await act(async () => { mountGoal(host('goal'), { store }); await store.open(project); });
  for (const fragment of ['Quote <fields> in CSV', '1,280', '720', 'incomplete', 'Command interrupted', 'Inspect the checkout',
    '--acknowledge-uncertain', 'Empty field', 'handles a comma', 'handles an empty cell', 'Shell #1', 'event 42', '1/1 test passed', 'output truncated', 'Inspection only', 'Ambiguous titles', '--test-reporter=tap', 'Exit code only']) {
    assert.ok(text().includes(fragment), fragment);
  }
  assert.ok(!document.querySelector('fields'));
  assert.equal(document.querySelector('#goal-panel #goal-objective')?.textContent, goal.objective);
  assert.equal(document.querySelector('#goal-panel [data-goal-status="paused"]')?.textContent, 'Paused');
  assert.equal(urls.length, 1);
  const buttons = () => [...document.querySelectorAll('button')];
  await act(async () => buttons().find(b => b.textContent.trim() === 'Preview undo').click());
  assert.deepEqual(urls, ['/api/projects/csv/goal', '/api/projects/csv/goal/undo-preview']);
  assert.match(text(), /export.js/);
  assert.match(text(), /File differs/);
  assert.match(text(), /backup is no longer available/);
  assert.equal(buttons().some(b => /^(Restore|Undo|Resume)$/.test(b.textContent.trim())), false);
  await act(async () => store.close());
});

test('unavailable goal poll preserves the last report and disables stale file comparisons until recovery', async () => {
  let offline = false, compared = 0;
  const store = createGoalStore(async url => {
    if (url.endsWith('undo-preview')) { compared++; return { preview }; }
    if (offline) throw Error('Read interrupted');
    return { goal: structuredClone(goal) };
  });
  const poll = () => store.projects({ projects: [project] });
  await store.open(project);
  await store.preview();
  offline = true;
  await poll();
  assert.equal(store.snapshot().goal?.runId, goal.runId);
  assert.match(store.snapshot().stale, /interrupted/);
  assert.equal(store.snapshot().preview, null);
  await store.preview();
  assert.equal(compared, 1);
  await store.projects(null);
  assert.equal(store.snapshot().project, project.id);
  offline = false;
  await poll();
  assert.equal(store.snapshot().stale, '');
  assert.equal(store.snapshot().error, '');
  await store.preview();
  assert.equal(compared, 2);
});

test('preview pagination belongs to its run and resets on invalidation', async () => {
  const full = { ...preview, attempts: preview.attempts.map(row => ({ ...row,
    files: Array.from({ length: 60 }, (_, i) => ({ path: row.runId + i, action: 'restore' })) })) };
  const store = createGoalStore(async url => url.endsWith('undo-preview') ? { preview: full } : { goal });
  await store.open(project);
  await store.preview();
  store.moreFiles('first');
  assert.equal(store.snapshot().visibleFiles.first, 100);
  assert.equal(store.snapshot().visibleFiles.second, undefined);
  await store.projects({ projects: [project] });
  assert.equal(store.snapshot().visibleFiles.first, 100);
  await store.refresh();
  assert.deepEqual(store.snapshot().visibleFiles, {});
});

test('an unchanged poll keeps the exact view, while a changed terminal attempt updates once', async () => {
  let calls = 0;
  const store = createGoalStore(async () => { calls++; return { goal: structuredClone(goal) }; });
  await store.open(project);
  const old = store.snapshot();
  await store.projects({ projects: [project] });
  assert.ok(store.snapshot() === old);
  assert.equal(calls, 2);
  let count = 0;
  const terminal = createGoalStore(async () => {
    count++;
    return { goal: { ...goal, status: 'complete', runId: count === 1 ? 'second' : 'third' } };
  });
  await terminal.open(project);
  const newer = { projects: [{ ...project, chats: [{ ...project.chats[0], runs: 3 }] }] };
  await terminal.projects(newer);
  await terminal.projects(newer);
  assert.equal(terminal.snapshot().goal.runId, 'third');
  assert.equal(count, 2);
});

test('a replaced goal cancels the previous read even before the initial response', async () => {
  const slow = Promise.withResolvers();
  let signal;
  const store = createGoalStore(async (url, options) => {
    if (!signal) { signal = options?.signal ?? {}; return slow.promise; }
    return { goal: { ...goal, chatId: 'new' } };
  });
  const loading = store.open(project);
  await store.projects({ projects: [{ ...project, goalChatId: 'new' }] });
  slow.resolve({ goal });
  await loading;
  assert.equal(signal.aborted, true);
  assert.equal(store.snapshot().goal.chatId, 'new');
});

test('older goal snapshots can omit the expected test mapping', () => {
  assert.deepEqual(goalChecks({ ...goal, expectedTests: undefined }).open.map(c => c.id), ['quotes', 'escape']);
});

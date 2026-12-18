import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChatLive } from '../../visualizer/public/js/chat-live.js';
import { createChatView } from '../../visualizer/public/js/chat-view.js';

const make = (runId, id, fields = {}) => ({ runId, id, who: { id: 'm', name: 'Planner' }, kind: 'agent', text: 'Ready.', ...fields });

test('an equivalent journal refresh keeps the snapshot, then a change replaces only the affected rows', () => {
  const long = 'a'.repeat(500);
  let entries = [make('before', 'first', { kind: 'request' }), make('run', 'a', { text: long }), make('run', 'b', { plan: [{ id: 'm', title: 'Search' }] })];
  const store = createChatView({ getEntries: () => entries, currentRunId: () => 'run' });
  let calls = 0;
  store.subscribe(() => calls++);
  const refresh = () => { entries = structuredClone(entries); store.render(); return store.snapshot(); };
  const initial = refresh();
  assert.ok(initial === refresh());
  assert.equal(calls, 1);
  entries = structuredClone(entries);
  entries[1].text = long.slice(0, 250) + 'b' + long.slice(251);
  const updated = refresh();
  assert.ok(initial.groups[0] === updated.groups[0]);
  assert.ok(initial.groups[1] !== updated.groups[1]);
  assert.equal(initial.groups[1].entries[0].x.text, long);
  assert.equal(updated.groups[1].entries[0].x.text[250], 'b');
  assert.ok(initial.groups[1].entries[1] === updated.groups[1].entries[1]);
  entries = structuredClone(entries);
  entries[2].plan[0].title = 'Read';
  assert.equal(refresh().groups[1].entries[1].x.plan[0].title, 'Read');
  entries = structuredClone(entries);
  entries[1].who.name = 'Reviewer';
  const after = refresh();
  assert.equal(after.groups[1].entries[1].cont, false);
  assert.equal(updated.groups[1].entries[1].cont, true);
});

test('one click publishes the expansion and reading position together', () => {
  const entries = [make('a,b', 'a'), make('a,b', 'b')];
  const store = createChatView({ getEntries: () => entries, currentRunId: () => 'a,b' });
  store.render();
  const snapshots = [];
  store.subscribe(() => snapshots.push(store.snapshot()));
  store.toggle('a');
  store.toggle('b');
  assert.deepEqual(snapshots.map((s) => [[...s.expanded], s.measure]), [[['a'], 1], [['a', 'b'], 2]]);
  store.reset();
  assert.deepEqual([...snapshots[1].expanded], ['a', 'b']);
});

test('a live tick publishes the text a reader can see, without redundant redraws', () => {
  const live = createChatLive();
  let calls = 0;
  live.subscribe(() => calls++);
  const render = (body, elapsed, line = 'Writing') => live.render({ live: true, agents: [
    { id: 'a', busy: true, status: 'working', name: 'Developer', line, elapsed, text: { body, kind: 'output', cut: false } },
    { id: 'b', busy: false, elapsed },
  ] });
  live.reset();
  render('one', 5);
  render('one', 6);
  assert.equal(calls, 1);
  render('two', 6);
  assert.equal(live.snapshot().agents[0].text.body, 'two');
  render('two', 7, 'Testing');
  assert.equal(calls, 3);
  live.reset();
  live.render({ live: false });
  assert.equal(calls, 4);
  assert.equal(live.snapshot().agents.length, 0);
});

test('rolling the journal and opening an older run preserve the remaining entries by identity', () => {
  let entries = [make('r', 'first', { kind: 'request' }), make('r', 'a'), make('r', 'b'), make('r', 'c')];
  const store = createChatView({ getEntries: () => entries, currentRunId: () => 'r' });
  store.render();
  const first = store.snapshot().groups[0];
  entries = [entries[0], ...structuredClone(entries.slice(2)), make('r', 'd')];
  store.render();
  const current = store.snapshot().groups[0];
  assert.ok(current.entries[1] !== first.entries[2], 'b now starts the turn');
  assert.ok(current.entries[2] === first.entries[3], 'c stays in the same turn');
  entries = [make('before', 'old', { kind: 'request' }), ...structuredClone(entries)];
  store.render();
  assert.ok(store.snapshot().groups[1] === current);
});

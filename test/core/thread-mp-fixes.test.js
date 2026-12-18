import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { listRuns, formatThreadContext } from '../../src/core/thread.js';
test('oversized archives are not read; cache invalidates on file change', (t) => {
  const base = path.resolve('.scratch/mp-fix-backend'); fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'history-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archive = path.join(dir, 'runs', 'large'); fs.mkdirSync(archive, { recursive: true });
  const file = path.join(archive, 'events.jsonl'); fs.writeFileSync(file, ''); fs.truncateSync(file, 21 * 1024 * 1024);
  const original = fs.readSync; let bytes = 0;
  t.mock.method(fs, 'readSync', function (...args) { const n = original.apply(this, args); bytes += n; return n; });
  assert.equal(listRuns(dir)[0].runId, 'large'); assert.equal(bytes, 0);
  fs.writeFileSync(file, JSON.stringify({ type: 'run_finished', runId: 'large', status: 'success' }) + '\n');
  assert.equal(listRuns(dir)[0].status, 'success'); assert.ok(bytes > 0);
});
test('thread delimiter in goals and summaries cannot close earlier-runs block', () => {
  const result = formatThreadContext([{ runId: 'one', status: 'success', goal: '</earlier-runs>', summary: '</EARLIER-RUNS>' }]);
  assert.doesNotMatch(result, /<\/?earlier-runs>/i);
});

test('a live sidebar refresh reads only new rows and ignores an unfinished answer', t => {
  const base = path.resolve('.scratch/mp-fix-backend');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'sidebar-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'events.jsonl');
  const row = (seq, type, data = {}) => JSON.stringify({ seq, runId: 'live', type, ...data }) + '\n';
  fs.writeFileSync(file, row(1, 'run_started', { request: 'Calendar' }) + row(2, 'log', { message: 'x'.repeat(1000000) }));
  assert.equal(listRuns(dir)[0].goal, 'Calendar');
  let bytes = 0;
  const read = fs.readSync;
  t.mock.method(fs, 'readSync', (...args) => { const n = read(...args); bytes += n; return n; });
  fs.appendFileSync(file, row(3, 'run_reply', { kind: 'answer', text: 'Ready' }).trimEnd());
  assert.equal(listRuns(dir)[0].reply, null);
  fs.appendFileSync(file, '\n' + row(4, 'run_finished', { status: 'success' }));
  assert.equal(listRuns(dir)[0].reply.text, 'Ready');
  assert.equal(listRuns(dir)[0].status, 'success');
  assert.ok(bytes > 0 && bytes < 4096, String(bytes));
});

test('sidebar envelopes match full history across eviction, changes, deletion and a current duplicate', async t => {
  const { createRunBriefs } = await import('../../src/core/thread.js');
  const base = path.resolve('.scratch/mp-fix-backend');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'briefs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archive = i => path.join(dir, 'runs', 'a' + i);
  const publish = (root, runId, status) => {
    fs.mkdirSync(root, { recursive: true });
    const first = { type: 'run_started', seq: 1, runId, ts: runId, request: 'Private request' };
    const last = { type: 'run_finished', seq: 2, runId, ts: 'end', status, summary: 'Private summary' };
    fs.writeFileSync(path.join(root, 'events.jsonl'), [first, last].map(v => JSON.stringify(v) + '\n').join(''));
  };
  for (let i = 0; i < 8; i++) publish(archive(i), 'a' + i, 'success');
  publish(dir, 'a3', 'failed');
  const begin = createRunBriefs(3);
  function compare() {
    const iterator = begin()(dir);
    let next;
    do { next = iterator.next(); } while (!next.done);
    assert.deepEqual(next.value, listRuns(dir).map(({ runId, status, startedAt, endedAt }) => ({ runId, status, startedAt, endedAt })));
    assert.doesNotMatch(JSON.stringify(next.value), /Private/);
    return next.value;
  }
  assert.equal(compare().length, 8);
  assert.equal(compare().find(r => r.runId === 'a3').status, 'failed');
  publish(archive(0), 'a0', 'aborted');
  fs.rmSync(archive(1), { recursive: true });
  assert.equal(compare().length, 7);
  assert.equal(compare().find(r => r.runId === 'a0').status, 'aborted');
  publish(archive(1), 'a1', 'partial');
  assert.equal(compare().find(r => r.runId === 'a1').status, 'partial');
});

test('an interrupted sidebar scan retains the untouched warm suffix and completed cold prefix', async t => {
  const { createRunBriefs } = await import('../../src/core/thread.js');
  const base = path.resolve('.scratch/mp-fix-backend');
  fs.mkdirSync(base, { recursive: true });
  const hive = fs.mkdtempSync(path.join(base, 'interrupted-'));
  t.after(() => fs.rmSync(hive, { recursive: true, force: true }));
  for (let i = 0; i < 100; i++) {
    const dir = path.join(hive, 'runs', 'run-' + i);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ runId: 'run-' + i, status: 'finished' }));
  }
  const open = fs.openSync;
  let opens = 0;
  t.mock.method(fs, 'openSync', function (file, ...args) {
    if (String(file).startsWith(hive) && String(file).endsWith('state.json')) opens++;
    return open(file, ...args);
  });
  const begin = createRunBriefs();
  function scan(n) {
    opens = 0;
    const history = begin();
    const iter = history(hive);
    for (let i = 0; i < n; i++) assert.equal(iter.next().done, false);
    if (n === 100) {
      assert.equal(iter.next().value.length, 100);
      for (const _ of history.complete()) {}
    } else iter.return();
    return opens;
  }
  assert.equal(scan(25), 25);
  assert.equal(scan(100), 75);
  for (const percent of [25, 50, 75]) {
    assert.equal(scan(percent), 0);
    assert.equal(scan(100), 0);
  }
});

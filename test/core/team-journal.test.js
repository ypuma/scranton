import './isolation-test-root.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';
import { createTeamJournal } from '../../src/core/team-journal.js';
import { createGoalReader, goalLauncher, goalStatus } from '../../src/core/goal-status.js';
import { quotePathArgument } from '../../src/core/run-summary.js';

const row = (seq, type, fields = {}, runId = 'goal') => JSON.stringify({ seq, type, runId, ...fields }) + '\n';
const ask = (seq, reason = 'Question') => row(seq, 'hitl_request', { reason, options: ['retry', 'abort'] });
const use = (seq, input, output = 0, id = 'goal') => row(seq, 'agent_usage', { agent: 'dwight', usage: { input, output } }, id);
const fixture = t => path.join(tempDir(t, 'fold-', '.scratch/team-journal'), 'events.jsonl');

test('warm reads match a complete LF-only fold at every byte boundary', t => {
  const file = fixture(t), read = createTeamJournal();
  const bytes = Buffer.from([row(1, 'run_started'), ask(2, 'Résumé 📁\u2028見積'), '{"bad":\r\nnull\n', use(3, 122, 7),
    row(4, 'agent_usage_missing', { agent: 'dwight' }), row(5, 'hitl_response'), use(5, 800),
    row(6, 'outside_write'), row(7, 'agent_finished', { agent: 'dwight', usage: { input: 205, output: 13 } }),
    ask(8), row(9, 'run_finished', { status: 'failed', summary: 'Stopped' })].join('').replaceAll('\n', '\r\n'));
  assert.equal(read(file, 'goal'), null);
  for (const byte of bytes) {
    fs.appendFileSync(file, Buffer.of(byte));
    const actual = read(file, 'goal');
    assert.deepEqual(actual, createTeamJournal()(file, 'goal'));
    if (actual?.pendingHuman?.requestSeq === 2) {
      assert.equal(actual.pendingHuman.reason, 'Résumé 📁\u2028見積');
      actual.pendingHuman.options.pop();
    }
  }
  assert.deepEqual(read(file, 'goal'), { pendingHuman: null, attempt: {
    tokens: 218, missing: 1, calls: 2, outsideWrites: 1, startedAt: undefined, endedAt: undefined, isolation: undefined,
    status: 'failed', summary: 'Stopped',
  } });
});

test('same-inode regrowth, rotations, missed files and request identities reset the projection', t => {
  const file = fixture(t), read = createTeamJournal(4);
  fs.writeFileSync(file, ask(1, 'First') + use(2, 1));
  assert.equal(read(file, 'goal').pendingHuman.reason, 'First');
  fs.writeFileSync(file, ask(1, 'Longer question') + use(2, 99) + use(3, 3));
  assert.equal(read(file, 'goal').attempt.tokens, 102);
  assert.equal(read(file, 'other'), null);
  fs.renameSync(file, file + '.old');
  assert.equal(read(file, 'goal'), null);
  fs.writeFileSync(file, use(1, 25, 4, 'other'));
  assert.equal(read(file, 'goal'), null);
  assert.equal(read(file, 'other').attempt.tokens, 29);
  fs.writeFileSync(file, '');
  assert.equal(read(file, 'other'), null);
});

test('an unchanged poll reads no file body, an append reads only guards and new data', t => {
  const file = fixture(t), read = createTeamJournal();
  fs.writeFileSync(file, row(1, 'agent_usage', { note: '長'.repeat(500000), agent: 'dwight', usage: { input: 66 } }));
  assert.equal(read(file, 'goal').attempt.tokens, 66);
  let bytes = 0;
  const original = fs.readSync;
  t.mock.method(fs, 'readSync', (...args) => {
    const n = original(...args);
    bytes += n;
    return n;
  });
  assert.equal(read(file, 'goal').attempt.tokens, 66);
  assert.equal(bytes, 0);
  fs.appendFileSync(file, use(2, 3));
  assert.equal(read(file, 'goal').attempt.tokens, 69);
  assert.ok(bytes > 0 && bytes < 1024);
});

test('a replaced descriptor or short read never mixes journal generations', t => {
  const file = fixture(t), read = createTeamJournal();
  fs.writeFileSync(file, use(1, 5));
  const original = fs.readSync;
  t.mock.method(fs, 'readSync', (...args) => {
    const n = original(...args);
    fs.renameSync(file, file + '.old');
    fs.writeFileSync(file, use(1, 77));
    return n;
  }, { times: 1 });
  assert.equal(read(file, 'goal').attempt.tokens, 77);
  fs.appendFileSync(file, use(2, 11));
  t.mock.method(fs, 'readSync', () => 0, { times: 1 });
  assert.equal(read(file, 'goal').attempt.tokens, 88);
});

test('status follows a claim from live to archive without attributing another run to it', async t => {
  const file = fixture(t), hive = path.dirname(file), read = createGoalReader();
  const goal = { chatId: 'csv', projectId: 'report', attempts: 1, runId: 'goal', status: 'owned' };
  fs.writeFileSync(file, use(1, 109));
  assert.deepEqual(await read(goal, hive, hive), goalStatus(goal, hive, hive));
  const archive = path.join(hive, 'runs', 'goal');
  fs.mkdirSync(archive, { recursive: true });
  fs.renameSync(file, path.join(archive, 'events.jsonl'));
  fs.writeFileSync(file, use(1, 500, 300, 'other'));
  assert.equal((await read(goal, hive, hive)).budget.used, 109);
  const two = { ...goal, attempts: 2, runId: 'other', attemptLog: [{ runId: 'goal', number: 1 }, { runId: 'other', number: 2 }] };
  assert.deepEqual((await read(two, hive, hive)).history.map(item => item.tokens), [109, 800]);
});

test('macOS recovery commands point at the matching bundled CLI even without a global launcher', () => {
  const contents = path.resolve("Scranton's Desktop.app/Contents"), root = path.join(contents, 'Resources', 'app');
  const node = path.join(contents, 'MacOS', 'scranton-node');
  assert.equal(goalLauncher(node, root), quotePathArgument(node) + ' ' + quotePathArgument(path.join(root, 'bin', 'scranton.js')));
  assert.equal(goalLauncher(node, path.resolve('src')), 'scranton');
  assert.equal(goalLauncher('node', root), 'scranton');
});

for (const status of ['running', 'paused']) test('reading a long ' + status + ' goal yields to the server and returns a complete snapshot', async t => {
  const file = fixture(t), hive = path.dirname(file), read = createGoalReader();
  const goal = { chatId: 'csv', projectId: 'report', attempts: 1, runId: 'goal', status };
  const n = 40000;
  fs.writeFileSync(file, Array.from({ length: n }, (_, i) => use(i + 1, 200)).join(''));
  let responsive = false;
  setImmediate(() => { responsive = true; });
  const result = await read(goal, hive, hive);
  assert.equal(responsive, true);
  assert.equal(result.budget.used, n * 200);
  assert.equal(result.history[0].calls, n);
});

test('a long archived history reads each missing attempt once even when it exceeds cache capacity', async t => {
  const file = fixture(t), hive = path.dirname(file), read = createGoalReader();
  const attemptLog = Array.from({ length: 142 }, (_, i) => ({ number: i + 1, runId: 'run' + i }));
  for (const { number, runId } of attemptLog) {
    const dir = path.join(hive, 'runs', runId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'events.jsonl'), use(1, number, 0, runId));
  }
  let opened = 0;
  const original = fs.openSync;
  t.mock.method(fs, 'openSync', (target, ...args) => {
    if (path.basename(target) === 'events.jsonl') opened++;
    return original(target, ...args);
  });
  const result = await read({ projectId: 'qa', attempts: attemptLog.length, attemptLog, runId: attemptLog.at(-1).runId, status: 'paused' }, hive, hive);
  assert.deepEqual(result.history.map(row => row.tokens), attemptLog.map(row => row.number));
  assert.equal(opened, attemptLog.length);
});

test('a single oversized event needs at most two passes through its bytes on cold HTTP reads', async t => {
  const file = fixture(t), hive = path.dirname(file), read = createGoalReader();
  const goal = { chatId: 'csv', projectId: 'report', attempts: 1, runId: 'goal', status: 'running' };
  fs.writeFileSync(file, row(1, 'agent_usage', { note: '長'.repeat(2600000), agent: 'dwight', usage: { input: 77 } }));
  let bytes = 0;
  const original = fs.readSync;
  t.mock.method(fs, 'readSync', (...args) => {
    const n = original(...args);
    bytes += n;
    return n;
  });
  assert.equal((await read(goal, hive, hive)).budget.used, 77);
  assert.ok(bytes < 2 * fs.statSync(file).size + 16384, 'bytes read ' + bytes);
});

test('short reads across UTF-8, block and guard boundaries make progress with bounded allocations', t => {
  const file = fixture(t), read = createTeamJournal();
  const body = row(1, 'agent_usage', { note: '長'.repeat(22000), agent: 'dwight', usage: { input: 31 } });
  fs.writeFileSync(file, body);
  const original = fs.readSync;
  const buffers = new Set();
  t.mock.method(fs, 'readSync', (fd, buffer, offset, length, position) => {
    buffers.add(buffer);
    assert.ok(buffers.size < 12, 'a partial read should reuse the remaining part of its buffer');
    return original(fd, buffer, offset, Math.min(37, length), position);
  });
  assert.equal(read(file, 'goal').attempt.tokens, 31);
  fs.appendFileSync(file, use(2, 11));
  assert.equal(read(file, 'goal').attempt.tokens, 42);
  assert.ok([...buffers].reduce((n, b) => n + b.byteLength, 0) <= Buffer.byteLength(body) + 1024);
});

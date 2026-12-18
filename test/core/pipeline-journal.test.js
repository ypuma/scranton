import './isolation-test-root.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createPipelineSupervisor } from '../../src/core/pipeline-supervisor.js';

function setup(t, overrides = {}) {
  const base = path.resolve('.scratch/pipeline/journal');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'fixture-'));
  const chat = { projectId: 'project', id: 'mychat' }, id = 'test1234';
  const pipeline = path.join(dir, 'projects', chat.projectId, 'chats', chat.id, 'pipeline');
  const run = path.join(pipeline, 'runs', id);
  const events = path.join(run, 'events.jsonl'), ledger = path.join(run, 'usage.jsonl');
  const statusFile = path.join(run, 'status.json');
  fs.mkdirSync(run, { recursive: true });
  fs.writeFileSync(statusFile, JSON.stringify({ schema: 1, run_id: id, status: 'suspended', created_at: '2024-01-01', ...overrides }));
  const supervisor = createPipelineSupervisor({ dataDir: dir, auth: {} });
  t.after(async () => { await supervisor.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const commands = [];
  const original = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', function(file, opts) {
    if (file === events || file === ledger) commands.push({ file, start: opts?.start ?? 0, end: opts?.end });
    return original.call(this, file, opts);
  });
  return { dir, id, run, pipeline, events, ledger, commands, chat, supervisor, original, statusFile, inspect: after => supervisor.inspect(chat, id, after) };
}

const lines = rows => rows.map(row => JSON.stringify(row) + '\n').join('');
const event = (seq, data = { value: 'ready' }, type = 'warning') => ({ seq, ts: 't' + seq, type, data });
const call = (input_tokens, output_tokens, extra) => ({ role: 'implementer', input_tokens, output_tokens, ...extra });

test('an early engine crash after directory creation keeps the launch error inspectable and sortable', async t => {
  const f = setup(t);
  fs.rmSync(f.statusFile);
  const requests = path.join(f.pipeline, 'requests');
  fs.mkdirSync(requests);
  fs.writeFileSync(path.join(requests, f.id + '.error.json'), JSON.stringify({ code: 2, message: 'Failed during startup' }));
  const doc = await f.inspect(4);
  assert.equal(doc.status, null);
  assert.equal(doc.launchError.message, 'Failed during startup');
  assert.equal(doc.lastSeq, 4);
  assert.ok(Number.isFinite(Date.parse(f.supervisor.list(f.chat).runs[0].createdAt)));
});

test('all pages match a complete read, including multibyte offsets, repeated reads and appends', async t => {
  const f = setup(t);
  const rows = Array.from({ length: 2055 }, (_, i) => event(i + 1, { value: 'Grüße 🛠'.repeat(i % 25) }));
  fs.writeFileSync(f.events, lines(rows));
  for (const cursor of [0, 504, 31, 1700, 2055, 2056, 0, 1234]) {
    const doc = await f.inspect(cursor);
    assert.deepEqual(doc.events, rows.slice(cursor, cursor + 500));
    assert.equal(doc.lastSeq, Math.min(cursor + 500, Math.max(cursor, rows.length)));
    assert.equal(doc.hasMore, cursor + 500 < rows.length);
  }
  f.commands.length = 0;
  await Promise.all(Array.from({ length: 6 }, () => f.inspect(2055)));
  assert.equal(f.commands.length, 0, 'idle polls should read no journal bytes');
  fs.appendFileSync(f.events, lines([event(2056)]));
  const reads = await Promise.all(Array.from({ length: 3 }, () => f.inspect(2055)));
  for (const view of reads) assert.deepEqual(view.events, [event(2056)]);
  assert.ok(f.commands.length > 0 && f.commands.every(r => r.start > 0), 'tailing must not scan from byte zero');
  assert.ok(f.commands.length <= 4, 'concurrent requests must share a refresh');
});

test('pages bound event bytes and have an explicit continuation until every large event is visible', async t => {
  const f = setup(t);
  fs.writeFileSync(f.events, lines(Array.from({ length: 9 }, (_, i) => event(i + 1, { value: 'x'.repeat(646000) }))));
  let after = 0, doc;
  do {
    doc = await f.inspect(after);
    assert.ok(doc.events.length > 0 && Buffer.byteLength(JSON.stringify(doc.events)) <= 2 * 1024 * 1024);
    for (const e of doc.events) assert.equal(e.seq, ++after);
    assert.equal(doc.lastSeq, after);
  } while (doc.hasMore);
  assert.equal(after, 9);
});

test('partial writes are retried, invalid records skipped once, replacements and truncations discard prior activity', async t => {
  const f = setup(t);
  const second = Buffer.from(lines([event(2, { msg: '🔧' })]));
  const split = second.indexOf(Buffer.from('🔧')) + 1;
  fs.writeFileSync(f.events, lines([event(1, call(3, 5), 'llm_call')]));
  fs.appendFileSync(f.events, second.subarray(0, split));
  const first = await f.inspect();
  assert.equal(first.lastSeq, 1);
  assert.equal(first.usage.calls, 1);
  assert.equal(first.stderrTail, '');
  fs.appendFileSync(f.events, second.subarray(split));
  fs.appendFileSync(f.events, '{broken\n' + 'x'.repeat(1024 * 1024 + 30));
  const next = await f.inspect(1);
  assert.deepEqual(next.events, [event(2, { msg: '🔧' })]);
  assert.match(next.stderrTail, /Skipped 2/);
  fs.appendFileSync(f.events, 'x\n' + lines([event(3, call(7, 9), 'llm_call')]));
  const completed = await f.inspect(2);
  assert.equal(completed.usage.tokens, 24);
  assert.equal(first.usage.tokens, 8, 'after publishing a snapshot it cannot be mutated');
  assert.match(completed.stderrTail, /Skipped 2/);
  fs.writeFileSync(f.events, lines([event(4)]));
  assert.equal((await f.inspect()).usage.calls, 0);
  fs.writeFileSync(f.events, lines([event(8), event(9)]));
  assert.deepEqual((await f.inspect()).events.map(e => e.seq), [8, 9]);
  fs.writeFileSync(f.events + '.new', lines([event(6), event(7)]));
  fs.renameSync(f.events + '.new', f.events);
  assert.deepEqual((await f.inspect()).events.map(e => e.seq), [6, 7]);
  fs.rmSync(f.events);
  assert.deepEqual((await f.inspect()).events, []);
});

test('valid unterminated terminal record counts once, including after newline recovery', async t => {
  const f = setup(t, { status: 'failed' });
  fs.writeFileSync(f.events, JSON.stringify(event(1, call(5, 8), 'llm_call')));
  assert.equal((await f.inspect()).usage.tokens, 13);
  fs.appendFileSync(f.events, '\n' + lines([event(2)]));
  const view = await f.inspect(1);
  assert.equal(view.usage.tokens, 13);
  assert.equal(view.lastSeq, 2);
});

test('the ledger can settle a call before its timeline event, without counting outstanding reservations as usage', async t => {
  const f = setup(t);
  const first = call(100, 8, { cached_input_tokens: 80, estimated: false });
  const second = call(200, 19, { estimated: true, role: 'reviewer' });
  const hold = call(400, 200, { reserved: true, estimated: true });
  fs.writeFileSync(f.events, lines([event(1, first, 'llm_call')]));
  fs.writeFileSync(f.ledger, lines([first, second, hold]));
  const a = (await f.inspect()).usage;
  assert.equal(a.tokens, 327);
  assert.equal(a.calls, 2);
  assert.equal(a.reservedCalls, 1);
  assert.equal(a.reservedTokens, 600);
  assert.equal(a.budgetTokens, 847);
  assert.equal(a.estimatedCalls, 1);
  assert.equal(a.cachedInput, 80);
  assert.equal(a.cost, null);
  assert.equal(a.byAgent.reviewer.tokens, 219);
  assert.equal(a.series.at(-1).tokens, 327);
  assert.equal(a.series.at(-1).ts, null);
  fs.appendFileSync(f.events, lines([event(2, second, 'llm_call')]));
  const b = (await f.inspect()).usage;
  assert.equal(b.series.at(-1).ts, 't2');
  fs.writeFileSync(f.ledger + '.new', lines([first, second, call(20, 10)]));
  fs.renameSync(f.ledger + '.new', f.ledger);
  const c = (await f.inspect()).usage;
  assert.equal(c.calls, 3);
  assert.equal(c.reservedTokens, 0);
  assert.equal(c.tokens, 357);
  assert.equal(c.budgetTokens, 277);
});

test('large ledgers remain visible, and do not need a full reread on idle', async t => {
  const f = setup(t);
  fs.writeFileSync(f.ledger, lines(Array.from({ length: 11000 }, () => call(1, 2, { scope: 'step:a', reserved: false, estimated: true }))));
  assert.ok(fs.statSync(f.ledger).size > 1024 * 1024);
  const { usage } = await f.inspect();
  assert.equal(usage.tokens, 33000);
  assert.equal(usage.calls, 11000);
  assert.ok(usage.series.length <= 120);
  f.commands.length = 0;
  assert.equal((await f.inspect()).usage.calls, 11000);
  assert.equal(f.commands.length, 0);
});

test('a concurrent ledger settlement is read from one descriptor, including the last row', async t => {
  const f = setup(t);
  fs.writeFileSync(f.ledger, lines([call(110, 30)]));
  fs.writeFileSync(f.ledger + '.new', lines([call(110, 30, { scope: 'step:1', estimated: false }), call(4, 8)]));
  const open = fs.createReadStream;
  let changed = false;
  // setup already installed an I/O counter.
  const source = f.original;
  open.mock.mockImplementation((file, options) => {
    if (file === f.ledger && !changed) {
      changed = true;
      fs.renameSync(f.ledger + '.new', file);
    }
    return source(file, options);
  });
  const a = await f.inspect();
  assert.ok([140, 152].includes(a.usage.tokens));
  assert.equal(a.stderrTail, '');
  assert.equal((await f.inspect()).usage.tokens, 152);
});

test('a terminal transition with no journal change reuses every complete record', async t => {
  const f = setup(t);
  fs.writeFileSync(f.events, lines([event(1), event(2)]));
  await f.inspect(2);
  f.commands.length = 0;
  fs.writeFileSync(f.statusFile, JSON.stringify({ schema: 1, run_id: f.id, status: 'failed' }));
  assert.equal((await f.inspect(2)).lastSeq, 2);
  assert.equal(f.commands.length, 0);
});

test('interrupted reservations stay out of settled totals even when only a status snapshot remains', async t => {
  const f = setup(t, { usage: { calls: 3, input_tokens: 1100, output_tokens: 30, estimated_cost: null,
    reserved_calls: 1, reserved_tokens: 120, reserved_input_tokens: 100, cached_input_tokens: 900,
    estimated_calls: 1, budget_tokens: 230, max_total_tokens: 5000 } });
  const { usage } = await f.inspect();
  assert.equal(usage.calls, 2);
  assert.equal(usage.input, 1000);
  assert.equal(usage.output, 10);
  assert.equal(usage.tokens, 1010);
  assert.equal(usage.reservedTokens, 120);
  assert.equal(usage.estimatedCalls, 0);
  assert.equal(usage.budgetTokens, 230);
  assert.equal(f.supervisor.list(f.chat).runs[0].usage.tokens, 1010);
});

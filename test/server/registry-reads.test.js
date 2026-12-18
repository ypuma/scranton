import test from 'node:test';
import assert from 'node:assert/strict';
import { createRegistryReads, immediate } from '../../src/server/registry-reads.js';

test('a late reader starts after its request and shares only the one waiting scan', async () => {
  const started = [], first = Promise.withResolvers();
  let title = 'old';
  const reads = createRegistryReads(function *(kind) {
    started.push(kind);
    const result = title;
    if (started.length === 1) yield first.promise;
    return result;
  }, () => false);
  const a = reads.read('projects');
  title = 'external change';
  const batch = Array.from({ length: 100 }, () => reads.read('projects'));
  assert.equal(new Set(batch).size, 1);
  assert.deepEqual(started, ['projects']);
  assert.equal(await reads.read('busy'), title);
  first.resolve();
  assert.equal(await a, 'old');
  assert.deepEqual(await Promise.all(batch), batch.map(() => title));
  title = 'later';
  assert.equal(await reads.read('projects'), title);
  assert.deepEqual(started, ['projects', 'busy', 'projects', 'projects']);
});

test('a disconnected batch cannot keep the scheduler alive or cancel a live waiter', async () => {
  const first = Promise.withResolvers();
  let started = 0, finished = 0;
  const reads = createRegistryReads(function *() {
    try {
      if (++started === 1) yield first.promise;
      return 'new';
    } finally { finished++; }
  }, () => false);
  const response = { destroyed: false };
  const lost = [reads.read('projects', response)];
  response.destroyed = true;
  for (let i = 0; i < 1000; i++) lost.push(reads.read('projects', { destroyed: true }));
  first.resolve();
  assert.ok((await Promise.all(lost)).every(item => item === undefined));
  assert.equal(started, 1);
  assert.equal(finished, 1);
  const pending = [reads.read('projects', { destroyed: true }), reads.read('projects', { destroyed: true }), reads.read('projects', {})];
  assert.deepEqual(await Promise.all(pending), [undefined, 'new', 'new']);
  assert.equal(started, 2);
});

test('a background read stops on shutdown, including work queued behind a wait', async () => {
  let closing = false, calls = 0;
  const first = Promise.withResolvers();
  const reads = createRegistryReads(function *() {
    calls++;
    yield first.promise;
    assert.fail('Read after closing');
  }, () => closing);
  const running = reads.read('recover');
  const pending = reads.read('recover');
  closing = true;
  first.resolve();
  await Promise.all([assert.rejects(running, { status: 503 }), assert.rejects(pending, { status: 503 })]);
  assert.equal(calls, 1);
});

test('edits at any pause restart the scan and close obsolete iterators', async () => {
  for (let cut = 0; cut < 12; cut++) {
    let calls = 0, closed = 0, generation = 0;
    const reads = createRegistryReads(function *() {
      calls++;
      const result = [];
      try {
        for (let i = 0; i < 12; i++) {
          result.push(generation);
          yield Promise.resolve().then(() => {
            if (i === cut && !generation) { generation++; reads.changed(); }
          });
        }
        return result;
      } finally { closed++; }
    }, () => false);
    assert.deepEqual(await reads.read('projects'), Array(12).fill(1));
    assert.equal(calls, 2);
    assert.equal(closed, calls);
  }
});

test('malformed reads reject their own waiters and do not poison a later scan', async () => {
  let started = 0;
  const reads = createRegistryReads(function *() {
    if (++started === 1) throw Error('unreadable');
    yield;
    return 'ok';
  }, () => false);
  const a = reads.read('projects'), b = reads.read('projects');
  await assert.rejects(a, /unreadable/);
  assert.equal(await b, 'ok');
});

test('the update guard computes its busy result and reserves the app before any other task can start', async () => {
  let started = false;
  function *inventory() {
    yield;
    queueMicrotask(() => { started = true; });
    yield;
    return started;
  }
  assert.equal(immediate(inventory()), false);
  assert.equal(started, false);
  await Promise.resolve();
  assert.ok(started);
});

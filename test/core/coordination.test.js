import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { getEventListeners } from 'node:events';
import { runDag } from '../../src/core/scheduler.js';
import { ChatRouter } from '../../src/core/chat-router.js';

test('abort wakes a paused scheduler with no active slots, even without an external notification', async () => {
  const controller = new AbortController();
  let wake, cancelled = false, cleaned = false;
  const job = runDag([{ id: 'm1' }], {
    signal: controller.signal, paused: () => true, maxParallel: 1,
    subscribe(fn) { wake = fn; return () => { cleaned = true; }; },
    run: () => assert.fail('must not launch while paused'),
  }).catch(error => { assert.match(error.message, /aborted/); cancelled = true; });
  controller.abort();
  await tick();
  const prompt = cancelled;
  wake();
  await job;
  assert.ok(prompt);
  assert.ok(cleaned);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

const plan = [
  { id: 'prior', dependsOn: [] }, { id: 'busy', dependsOn: [] },
  { id: 'skipped', dependsOn: ['prior'] }, { id: 'held', dependsOn: ['busy'] },
  { id: 'next', dependsOn: [] },
];

test('a failed blocked callback cannot abandon already running milestones', async () => {
  const journal = [], done = Promise.withResolvers();
  let error;
  const job = runDag(plan, {
    maxParallel: 2,
    run: async m => {
      if (m.id === 'prior') return 'skipped';
      await done.promise;
      journal.push(m.id);
      return 'passed';
    },
    blocked: async () => { throw Error('journal unavailable'); },
  }).catch(e => { error = e; journal.push('settled'); });
  await tick();
  done.resolve();
  await job;
  await tick();
  assert.match(error.message, /journal unavailable/);
  assert.deepEqual(journal, ['busy', 'settled']);
});

for (const cancel of [true, false]) test('no work starts after ' + (cancel ? 'abort' : 'failure') + ' while reporting blocked siblings', async () => {
  const launched = [], controller = new AbortController(), pause = Promise.withResolvers();
  const job = runDag(plan, {
    maxParallel: 2, signal: controller.signal,
    run: async m => {
      launched.push(m.id);
      if (m.id === 'prior') return 'skipped';
      if (m.id === 'busy') {
        await pause.promise;
        if (!cancel) throw Error('worker failed');
      }
      return 'passed';
    },
    blocked: async () => {
      if (cancel) controller.abort();
      pause.resolve();
      await tick();
    },
  });
  await assert.rejects(job, cancel ? /aborted/ : /worker failed/);
  assert.deepEqual(launched, ['prior', 'busy']);
});

test('all four-node DAGs respect prerequisites, blocked closure and slot limits in either order', async () => {
  // 64 edge sets x 16 failure sets x 2 plan orders x 3 slot counts.
  for (let edges = 0; edges < 64; edges++) {
    let edge = 0;
    const steps = Array.from({ length: 4 }, (_, i) => ({
      id: 'm' + i,
      dependsOn: Array.from({ length: i }, (_, j) => 'm' + j).filter(() => edges & (1 << edge++)),
    }));
    for (let failures = 0; failures < 16; failures++) {
      const expected = new Map();
      for (const [i, step] of steps.entries()) expected.set(step.id, step.dependsOn.some(id => expected.get(id) !== 'passed')
        ? 'blocked' : failures & (1 << i) ? 'failed' : 'passed');
      for (const milestones of [steps, steps.toReversed()]) for (const maxParallel of [1, 2, 4]) {
        const observed = new Map();
        let active = 0;
        const outcomes = await runDag(milestones, {
          maxParallel,
          run: async (step, index, done) => {
            assert.equal(milestones[index].id, step.id);
            assert.ok(step.dependsOn.every(id => observed.get(id) === 'passed' && done.includes(id)));
            assert.ok(++active <= maxParallel);
            await Promise.resolve();
            --active;
            assert.ok(!observed.has(step.id));
            observed.set(step.id, expected.get(step.id));
            return expected.get(step.id);
          },
          blocked: (step, deps) => {
            assert.ok(!observed.has(step.id));
            assert.ok(deps.some(id => observed.has(id) && observed.get(id) !== 'passed'));
            observed.set(step.id, 'blocked');
          },
        });
        assert.deepEqual(observed, expected);
        assert.equal(outcomes.length, 4);
        assert.equal(active, 0);
      }
    }
  }
});

function chat(t) {
  const base = path.resolve('.scratch/coordination-tests');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'router-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const events = [];
  const router = new ChatRouter({ hiveDir: dir, runId: 'cooperation', emit: (type, fields) => events.push({ type, ...fields }) });
  router.register('test');
  return { router, events, send: text => router.send('human', { to: 'test', text }) };
}

test('chat sent during attachment cannot be left queued behind an empty flush', async t => {
  const { router, send } = chat(t);
  let count = 0;
  const attached = router.attach('test', { sendMessage: async () => { count++; return { ok: true }; } });
  const delivery = await send('during attach');
  await attached;
  assert.equal(delivery.delivery, 'delivered');
  assert.equal(count, 1);
  await router.close();
});

test('closing a recipient settles pending deliveries even if an acknowledgement is lost', async t => {
  const { router, send, events } = chat(t);
  const ack = Promise.withResolvers();
  await router.attach('test', { sendMessage: () => ack.promise });
  const replies = Promise.all([send('first'), send('second')]);
  router.finish('test');
  let closed = false;
  const closing = router.close().then(() => { closed = true; });
  await tick();
  const prompt = closed;
  ack.resolve({ ok: true });
  await closing;
  assert.deepEqual((await replies).map(r => r.delivery), ['unknown', 'rejected']);
  assert.deepEqual(events.filter(e => e.type === 'chat_delivery').map(e => e.delivery), ['unknown', 'rejected']);
  assert.ok(prompt);
});

test('a restored pending recipient can be registered after a revision without reviving old messages', async t => {
  const { router, send } = chat(t);
  await send('removed');
  router.finish('test');
  assert.equal((await send('closed')).delivery, 'rejected');
  router.register('test', 'Developer', 'm2', { reopen: true });
  const received = [];
  await router.attach('test', { sendMessage: async text => { received.push(text); return { ok: true }; } });
  assert.equal((await send('new task')).delivery, 'delivered');
  assert.equal(received.length, 1);
  assert.match(received[0], /new task$/);
  await router.close();
});

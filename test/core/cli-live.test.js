import assert from 'node:assert/strict';
import test from 'node:test';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { startCliLive, streamAnswer } from '../../src/core/cli-live.js';

const detail = id => ({ workflowId: id, callId: 'call', step: 'tool:0:0', tool: 'write', args: { path: id + '.txt', content: 'ok' },
  deadline: new Date(Date.now() + 30000).toISOString(), timeoutSeconds: 30 });
const prompt = id => ({ phase: 'waiting_approval', detail: detail(id) });

function liveFixture(t, ids, input, overrides = {}) {
  const stdin = new PassThrough(); stdin.isTTY = true;
  const calls = [], states = new Map(ids.map(id => [id, prompt(id)]));
  let err = '', out = '';
  const stderr = { isTTY: true, write(s) {
    err += s;
    if (s.includes('[y/N]')) queueMicrotask(() => input({ text: s, stdin, calls, states }));
  } };
  const stdout = { write(s) { out += s; } };
  const client = {
    retrieveWorkflow: () => ({ getStatus: async () => ({ status: 'PENDING' }) }),
    getEvent: async id => states.get(id),
    listWorkflows: async () => ids.map(workflowId => ({ workflowId, status: 'PENDING' })),
    async *readStream() {},
    send: async (...args) => { calls.push(args); },
    shutdown: async () => {},
    ...overrides,
  };
  const live = startCliLive({ openClient: async () => client, workflows: () => client.listWorkflows(),
    stdout, stderr, stdin, scope: '', pollMs: 5 });
  t.after(async () => { await live.stop(); stdin.destroy(); });
  const until = async predicate => {
    for (let n = 0; n < 180; n++) {
      if (predicate()) return;
      await sleep(5);
    }
    assert.fail('Timed out waiting for live output: ' + err);
  };
  return { calls, states, until, err: () => err, out: () => out };
}

test('a verdict in another window retires the CLI prompt without submitting a denial or blocking another agent', async t => {
  const h = liveFixture(t, ['first', 'second'], ({ text, stdin, states }) => {
    if (text.includes('first.txt')) states.set('first', { phase: 'tool_call' });
    else stdin.write('yes\n');
  });
  await h.until(() => h.calls.length);
  assert.deepEqual(h.calls.map(([id, verdict]) => [id, verdict.approved]), [['second', true]]);
  assert.doesNotMatch(h.err(), /[Dd]enied|[Dd]enial/);
  assert.match(h.err(), /no longer pending/);
});

test('one missed scan and event read recover without suppressing a later approval', async t => {
  let scans = 0, events = 0;
  const h = liveFixture(t, ['one'], ({ stdin }) => stdin.write('no\n'), {
    listWorkflows: async () => {
      if (!scans++) throw Error('Temporary outage');
      return [{ workflowId: 'one', status: 'PENDING' }];
    },
    getEvent: async () => {
      if (++events === 2) throw Error('Temporary outage');
      return prompt('one');
    },
  });
  await h.until(() => h.calls.length);
  assert.deepEqual(h.calls.map(([id, v]) => [id, v.approved]), [['one', false]]);
  assert.equal(h.err().match(/Approval required/g)?.length, 1);
});

test('partial output resumes at the next offset with intact line and attempt state', async t => {
  const offsets = [];
  const h = liveFixture(t, ['one'], () => {}, {
    getEvent: async () => ({ phase: 'thinking' }),
    async *readStream(id, key, { fromOffset }) {
      offsets.push(fromOffset);
      if (fromOffset === 0) {
        yield { offset: 0, value: { type: 'attempt_start', step: 'llm:0', attempt: 1 } };
        yield { offset: 1, value: { kind: 'text', step: 'llm:0', attempt: 1, delta: 'line one\npart' } };
        throw Error('Temporary stream interruption');
      }
      yield { offset: 2, value: { kind: 'text', step: 'llm:0', attempt: 1, delta: 'ial\n' } };
    },
  });
  await h.until(() => h.out().includes('partial'));
  assert.deepEqual(offsets, [0, 2]);
  assert.equal(h.out(), '[one] line one\n[one] partial\n');
});

test('retry an unacknowledged answer only for the same pending step and with the same idempotency key', async t => {
  const sends = [];
  const h = liveFixture(t, ['one'], ({ stdin }) => stdin.write('y\n'), {
    send: async (...args) => {
      sends.push(args);
      if (sends.length === 1) throw Error('Temporary send interruption');
    },
  });
  await h.until(() => h.err().includes('Approval sent'));
  assert.equal(h.err().match(/Approval required/g)?.length, 1);
  assert.equal(sends.length, 2);
  assert.deepEqual(sends[0], sends[1]);
  assert.equal(sends[0].at(-1), JSON.stringify(['one', 'tool:0:0', 'call']));
});

test('a changed step cancels an unacknowledged send without forwarding an answer', async t => {
  const sends = [];
  let second = false;
  const h = liveFixture(t, ['one'], ({ stdin, text }) => stdin.write(text.includes('one.txt') ? 'y\n' : 'no\n'), {
    getEvent: async () => second ? { phase: 'waiting_approval', detail: { ...detail('one'), step: 'tool:1:0', args: { path: 'next.txt' } } } : prompt('one'),
    send: async (id, verdict) => {
      sends.push([verdict.step, verdict.approved]);
      if (!second) { second = true; throw Error('Unconfirmed'); }
    },
  });
  await h.until(() => h.err().includes('Denial sent'));
  assert.deepEqual(sends, [['tool:0:0', true], ['tool:1:0', false]]);
});

test('the terminal replaces a buffered failed attempt with its wait time and shows only the final answer', async () => {
  const step = 'llm:0';
  const client = { async *readStream() {
    yield { value: { type: 'attempt_start', step, attempt: 1 } };
    yield { value: { v: 1, step, attempt: 1, kind: 'text', delta: 'discard this' } };
    yield { value: { type: 'retry_wait', step, attempt: 1, retry: { reason: 'rate_limit', attempt: 2, until: new Date(Date.now() + 3200).toISOString() } } };
    await sleep(45);
    yield { value: { type: 'attempt_start', step, attempt: 2 } };
    yield { value: { v: 1, step, attempt: 2, kind: 'text', delta: 'Ready' } };
  } };
  let output = '';
  await streamAnswer(client, 'qa', { stdout: { write(s) { output += s; } } });
  assert.match(output, /^\[qa\] Rate limited.*Retrying in [34]s\.\n\[qa\] Ready\n$/);
});

test('a short outage after the answer retries the same decision without a second prompt', async t => {
  const attempts = [];
  const h = liveFixture(t, ['one'], ({ stdin }) => stdin.write('n\n'), {
    send: async (...args) => {
      attempts.push(args);
      if (attempts.length <= 4) throw Error('Temporary outage');
    },
  });
  await h.until(() => h.err().includes('Denial sent'));
  assert.equal(h.err().match(/Approval required/g)?.length, 1);
  assert.equal(attempts.length, 5);
  for (const attempt of attempts) assert.deepEqual(attempt, attempts[0]);
});

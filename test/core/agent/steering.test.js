import test from 'node:test';
import assert from 'node:assert/strict';
import { readAgentHistory } from '../../../src/core/agent/index.js';
import { createScriptedProvider } from '../../../src/core/llm/index.js';
import { fixture } from './helpers.js';

const answer = { text: 'Updated [TASK_COMPLETE]' };
const draft = { text: 'Original [BLOCKED]' };
const hint = 'Please use the revised requirement.';

test('a follow-up arriving during a final reply is consumed once and changes the verdict', async t => {
  const s = await fixture(t);
  const llm = createScriptedProvider([draft, answer]);
  const seen = [];
  let runner, attached;
  runner = s.start({ invocationKey: 'one', llm, maxTurns: 2, async onAssistantMessage(text) {
    seen.push(text);
    if (text !== draft.text) return;
    attached = s.start({ invocationKey: 'one', llm });
    for (const [handle, message] of [[runner, hint], [attached, 'Please check it twice.']]) {
      assert.deepEqual(await handle.sendMessage(message), { ok: true, delivery: 'delivered' });
    }
  } });
  const result = await runner.done;
  assert.equal(result.ok, true, result.failure?.message);
  assert.deepEqual(await attached.done, result);
  assert.equal(result.keyword, 'TASK_COMPLETE');
  assert.equal(result.text, answer.text);
  assert.equal(result.turns, 2);
  assert.deepEqual(seen, [draft.text, answer.text]);
  assert.equal(llm.calls[0].cacheKey, llm.calls[1].cacheKey);
  const history = await readAgentHistory(s.runtime, runner.workflowId);
  const closing = llm.calls[1].context.messages.at(-1);
  assert.equal(closing.role, 'user');
  assert.match(closing.content, /^\[Scranton runtime\] This is your final turn/);
  assert.deepEqual([...history.slice(0, -1), closing], llm.calls[1].context.messages);
  assert.equal(history.some(m => m.content === closing.content), false);
  assert.deepEqual(history.slice(-3, -1), [hint, 'Please check it twice.'].map(content => ({ role: 'user', content })));
  assert.equal((await runner.sendMessage('after')).delivery, 'rejected');
});

test('a final reply waits for a submission that is still entering the durable mailbox', async t => {
  const s = await fixture(t);
  const llm = createScriptedProvider([draft, answer]);
  const send = s.runtime.send.bind(s.runtime);
  const started = Promise.withResolvers();
  let runner, pending;
  t.mock.method(s.runtime, 'send', async (...args) => {
    started.resolve();
    await new Promise(resolve => setImmediate(resolve));
    await send(...args);
  });
  runner = s.start({ llm, async onAssistantMessage(text) {
    if (text !== draft.text) return;
    pending = runner.sendMessage(hint);
    await started.promise;
  } });
  const result = await runner.done;
  assert.equal((await pending).delivery, 'delivered');
  assert.equal(result.turns, 2);
  assert.equal(llm.calls.at(-1).context.messages.at(-1).content, hint);
  assert.equal(result.keyword, 'TASK_COMPLETE');
});

test('the last permitted model turn and a completed reattachment reject further steering', async t => {
  const s = await fixture(t);
  const llm = createScriptedProvider([answer]);
  let runner, acknowledgement;
  runner = s.start({ invocationKey: 'last', llm, maxTurns: 1, async onAssistantMessage() {
    acknowledgement = await runner.sendMessage(hint);
  } });
  const result = await runner.done;
  assert.equal(result.ok, true);
  assert.equal(result.turns, 1);
  assert.equal(acknowledgement.delivery, 'rejected');
  const same = s.start({ invocationKey: 'last', llm });
  assert.equal((await same.sendMessage(hint)).delivery, 'rejected');
  assert.deepEqual(await same.done, result);
  assert.equal(llm.calls.length, 1);
  assert.equal(s.runtime.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE topic='steer'").get().n, 0);
});

test('an uncertain send does not trigger an empty turn or a false acknowledgement', async t => {
  const s = await fixture(t);
  const llm = createScriptedProvider([answer]);
  t.mock.method(s.runtime, 'send', async () => { throw Error('Transport unavailable'); });
  let runner;
  runner = s.start({ llm, async onAssistantMessage() {
    assert.equal((await runner.sendMessage(hint)).delivery, 'unknown');
  } });
  const result = await runner.done;
  assert.equal(result.ok, true);
  assert.equal(result.turns, 1);
  assert.equal(llm.calls.length, 1);
});

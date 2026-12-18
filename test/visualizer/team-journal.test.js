import assert from 'node:assert/strict';
import test from 'node:test';
import { createState, receive } from '../../visualizer/public/js/state.js';
import { createTeamJournal, CHAT_EVENTS_MAX } from '../../visualizer/public/js/team-journal.js';
import { teamChatAdapter } from '../../visualizer/public/js/chat-adapter-team.js';
import { toolHistory } from '../../visualizer/public/js/tool-results.js';

function setup(size) {
  const buffer = createTeamJournal(size);
  let live = createState(), seq = 0;
  function send(type, fields = {}) {
    const { state, event } = receive(live, { runId: 'original', agent: 'dwight', instanceId: 'dwight-m1', seq: ++seq, type, ...fields });
    buffer.append(event, live, state);
    live = state;
    return state;
  }
  send('run_started', { request: 'Request' });
  return { send, buffer };
}

test('at the cap only transcript work invalidates Chat, including a new event at constant length', () => {
  const { send, buffer } = setup();
  send('instance_started');
  for (let i = 0; i < CHAT_EVENTS_MAX; i++) send('agent_message', { text: 'row-' + i });
  const first = buffer.events();
  const version = buffer.version();
  assert.equal(first.length, CHAT_EVENTS_MAX);
  assert.equal(first[0].request, 'Request');
  assert.equal(first[1].text, 'row-1');
  for (let i = 0; i < 100; i++) {
    send('agent_status', { status: 'working' });
    send('agent_usage', { usage: { input: 12, output: 4 } });
    send('log', { message: 'tick' });
    send('agent_message', { seq: 100, text: 'stale' });
  }
  assert.equal(buffer.version(), version);
  assert.ok(buffer.events() === first);
  send('agent_message', { text: 'fresh\u202e text' });
  assert.equal(buffer.version(), version + 1);
  assert.equal(buffer.events().length, CHAT_EVENTS_MAX);
  assert.equal(buffer.events().at(-1).text, 'fresh text');
  assert.equal(first.at(-1).text, 'row-4999');
  assert.equal(buffer.events()[0].request, 'Request');
  send('run_started', { runId: 'next', request: 'Different' });
  assert.equal(buffer.events().length, 1);
  assert.equal(buffer.events()[0].request, 'Different');
  buffer.reset();
  assert.deepEqual(buffer.events(), []);
});

test('one slot per tool, receipts are paired by call and lane, independent of status traffic', () => {
  const { send, buffer } = setup(4);
  const a = 'a'.repeat(24), b = 'b'.repeat(24);
  send('agent_message', { text: 'intent' });
  send('agent_tool', { tool: 'read', toolCallId: a });
  send('agent_tool', { tool: 'read', toolCallId: b, instanceId: 'dwight-m2' });
  const finish = (id, outcome, lane) => send('agent_status', { status: 'thinking', instanceId: 'dwight-m' + lane,
    toolResult: { tool: 'read', toolCallId: id, outcome, durationMs: 927, truncated: true } });
  const pending = buffer.events();
  finish(a, 'ok', 2);
  assert.ok(buffer.events() === pending);
  finish(b, 'ok', 2);
  const state = finish(a, 'denied', 1);
  finish(a, 'ok', 1);
  assert.equal(buffer.events().length, 6);
  assert.equal(pending.length, 4);
  const chat = teamChatAdapter({ events: buffer.events(), state });
  assert.deepEqual(chat.map(e => e.kind), ['request', 'agent', 'activity', 'activity']);
  assert.match(chat[2].text, /Denied/);
  assert.match(chat[3].text, /Done · Partial output · 927 ms/);
  assert.deepEqual([...toolHistory(buffer.events()).values()].map(r => r.outcome), ['denied', 'ok']);
  send('agent_message', { text: 'wrap' });
  send('agent_message', { text: 'wrap2' });
  assert.equal(buffer.events().length, 5);
  assert.equal(buffer.events().filter(e => e.toolResult).length, 1);
  assert.equal(buffer.events()[1].toolCallId, b);
});

test('missing instance registration can change how a prior message is addressed', () => {
  const { send, buffer } = setup();
  const raw = 'lane11';
  const before = send('chat_message', { id: 'm', from: 'human', to: raw, text: 'Go' });
  const version = buffer.version();
  const context = state => teamChatAdapter({ events: buffer.events(), state }).at(-1).context;
  assert.match(context(before), /lane11/);
  const after = send('agent_status', { instanceId: raw, milestoneId: 'm1', status: 'thinking' });
  assert.equal(buffer.version(), version + 1);
  assert.match(context(after), /Developer \(m1\)/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readAgentHistory } from '../../../src/core/agent/index.js';
import { createScriptedProvider } from '../../../src/core/llm/index.js';
import { fixture } from './helpers.js';

const done = { text: 'Ready [TASK_COMPLETE]' };
const read = (offset = 1, limit) => ({ name: 'read', arguments: { path: 'example', offset, ...(limit && { limit }) } });
const edit = { name: 'edit', arguments: { path: 'example', oldText: 'title', newText: 'heading' } };
const write = { name: 'write', arguments: { path: 'example', content: 'replacement' } };
const regenerate = { name: 'write', arguments: { ...write.arguments, replaceUnread: true } };
const original = 'title\nline 2\npersonal work\nlast line';
const context = { tools: ['read', 'edit', 'write'] };
const receipts = async (s, r, options) => (await readAgentHistory(s.runtime, r.workflowId, options)).filter(m => m.role === 'toolResult');

async function script(t, batches, { text = original, after, options } = {}) {
  const llm = createScriptedProvider([...batches.map(raw => ({ toolCalls: Array.isArray(raw) ? raw : [raw] })), done]);
  const s = await fixture(t, { llm, agentConfig: context, onToolEnd: after && (async (data, step) => after(file, step, data)), ...options });
  const file = path.join(s.dir, 'example');
  await fs.writeFile(file, text);
  const r = s.start(), result = await r.done;
  assert.ok(result.ok, result.failure?.message);
  const out = await receipts(s, r);
  assert.doesNotMatch(JSON.stringify(out), /[a-f0-9]{64}/);
  return { s, r, file, out, actual: await fs.readFile(file, 'utf8') };
}

for (const [label, text, page] of [
  ['head', original, read(1, 2)],
  ['tail', original, read(3)],
  ['last newline', original + '\n', read(4)],
  ['oversized line', 'x'.repeat(65000), read()],
  ['default row cap', 'x\n'.repeat(2001), read()],
  ['byte cap', ('界'.repeat(300) + '\n').repeat(60), read()],
]) test('a ' + label + ' read cannot silently lose unseen file content', async t => {
  const { actual, out } = await script(t, [page, write], { text });
  assert.equal(out[0].isError, false);
  assert.equal(out[1].isError, true);
  assert.match(out[1].content, /unread|part of|incomplete/i);
  assert.match(out[1].content, /replaceUnread/);
  assert.equal(actual, text);
});

for (const [label, pages, ok] of [
  ['out of order', [read(4), read(2, 2), read(1, 1)], true],
  ['overlapping', [read(2, 2), read(1, 2), read(3)], true],
  ['one gap', [read(1, 2), read(4)], false],
  ['repeated', [read(2), read(2), read(2)], false],
  ['read several in a single turn', [[read(3), read(1, 2)]], true],
  ['partial after full', [read(), read(3)], true],
  ['fill gap within write batch', [read(3), [read(1, 2), write]], false],
]) test('coverage of the same revision, ' + label, async t => {
  const { actual, out } = await script(t, label.startsWith('fill') ? pages : [...pages, write]);
  assert.equal(out.at(-1).isError, !ok);
  assert.equal(actual, ok ? 'replacement' : original);
  if (label.startsWith('fill')) assert.doesNotMatch(out.at(-1).content, /offset=/);
  else if (!ok) assert.match(out.at(-1).content, /offset=\d+/);
});

test('a same-response read cannot present its unseen bytes as reviewed', async t => {
  const { out, actual } = await script(t, [[read(), write]]);
  assert.equal(actual, original);
  assert.match(out[1].content, /same (turn|response)|next turn/i);
});

for (const attempt of [write, regenerate]) test('a queued read never erases an earlier stale-write guard, regenerate=' +
  Boolean(attempt.arguments.replaceUnread), async t => {
  const { actual, out } = await script(t, [read(), [read(), attempt]], {
    after: (file, step) => step === 'tool:0:0' && fs.writeFile(file, 'new edit'),
  });
  assert.equal(actual, 'new edit');
  assert.match(out.at(-1).content, /changed.*read/i);
});

test('page coverage restarts on a new revision, even if the unseen line count matches', async t => {
  const { actual, out } = await script(t, [read(1, 2), read(3), write], {
    after: (file, step) => step === 'tool:0:0' && fs.writeFile(file, 'editor\n' + original.slice(6)),
  });
  assert.match(out.at(-1).content, /offset=1/);
  assert.match(actual, /^editor/);
});

for (const earlier of [[], [read(1, 1)]]) test('exact editing preserves unread lines without licensing a full overwrite, reads=' + earlier.length, async t => {
  const { actual, out } = await script(t, [...earlier, edit, write]);
  assert.equal(out.at(-2).isError, false);
  assert.equal(out.at(-1).isError, true);
  assert.equal(actual, original.replace('title', 'heading'));
});

test('deliberate regeneration works after a clipped line and a later write can build on it', async t => {
  const { actual, out } = await script(t, [read(), regenerate,
    { ...write, arguments: { path: 'example', content: 'done' } }], { text: 'x'.repeat(65000) });
  assert.equal(actual, 'done');
  assert.equal(out[1].isError, false);
  assert.match(out[1].content, /unread/i);
});

test('a refusal before an approval request does not ask a person to authorize an impossible write', async t => {
  const llm = createScriptedProvider([{ toolCalls: [read(1, 1)] }, { toolCalls: [write] }, { toolCalls: [regenerate] }, done]);
  const s = await fixture(t, { llm, agentConfig: context, approvals: { tools: ['write'], timeoutSeconds: 0.02 } });
  await fs.writeFile(path.join(s.dir, 'example'), original);
  const requests = [], register = s.runtime.registerWorkflow.bind(s.runtime);
  s.runtime.registerWorkflow = (name, body) => register(name, (wf, input) => {
    const set = wf.setTimedEvent.bind(wf);
    wf.setTimedEvent = (key, value) => {
      if (value.phase === 'waiting_approval') requests.push(value.detail);
      return set(key, value);
    };
    return body(wf, input);
  });
  const r = s.start();
  assert.ok((await r.done).ok);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].step, 'tool:2:0');
  assert.equal(requests[0].args.replaceUnread, true);
  const out = await receipts(s, r);
  assert.match(out[1].content, /unread/i);
  assert.match(out[2].content, /timed out/i);
  assert.equal(await fs.readFile(path.join(s.dir, 'example'), 'utf8'), original);
});

test('continuation after a summary requires the omitted lines again', async t => {
  const llm = createScriptedProvider([{ toolCalls: [read(2)], usage: { input: 99 } }, { text: 'Read last lines' }, done]);
  const s = await fixture(t, { llm, agentConfig: context, compactTokenLimit: 80 });
  const file = path.join(s.dir, 'example');
  await fs.writeFile(file, original);
  const r = s.start();
  assert.ok((await r.done).ok);
  const fileReads = new Map(), messages = await readAgentHistory(s.runtime, r.workflowId, { forContinuation: true, fileReads });
  assert.equal([...fileReads.values()].length, 1);
  assert.doesNotMatch(JSON.stringify(messages), /[a-f0-9]{64}|personal work/);
  const extra = createScriptedProvider([{ toolCalls: [write] }, { toolCalls: [read(1, 1)] }, { toolCalls: [write] },
    { toolCalls: [read(2)] }, { toolCalls: [write] }, done]);
  const next = s.start({ llm: extra, messages, fileReads, compactTokenLimit: 20000, sessionId: r.sessionId });
  assert.ok((await next.done).ok);
  const out = await receipts(s, next);
  assert.equal(out[0].isError, true);
  assert.match(out[0].content, /context/i);
  assert.equal(out[2].isError, true);
  assert.match(out[2].content, /offset=2/);
  assert.equal(out[4].isError, false);
  assert.equal(await fs.readFile(file, 'utf8'), 'replacement');
});

for (const [label, opts] of [['ordinary', {}], ['no read tool', { agentConfig: { tools: ['write'] } }],
  ['approval before read', { approvals: { tools: ['read', 'write'], timeoutSeconds: 0.02 } }]]) {
  test('an unobserved, nonempty target needs deliberate replacement, ' + label, async t => {
    const { actual, out } = await script(t, [write], { options: opts });
    assert.equal(actual, original);
    assert.ok(out[0].isError);
    assert.match(out[0].content, /unread/i);
    assert.match(out[0].content, /replaceUnread/);
    assert.doesNotMatch(out[0].content, /personal work|denied/i);
  });
}

test('the agent can regenerate a file without reading it when requested explicitly', async t => {
  const { actual, out } = await script(t, [regenerate]);
  assert.equal(actual, 'replacement');
  assert.match(out[0].content, /unread/);
});

test('scaffolding into an empty file does not discard content or need a read', async t => {
  const { actual, out } = await script(t, [write], { text: '' });
  assert.equal(actual, 'replacement');
  assert.doesNotMatch(out[0].content, /unread|without a recorded read/);
});

test('an unsuccessful binary read cannot count as seeing the contents', async t => {
  const { actual, out } = await script(t, [read(), write], { text: 'data\0data' });
  assert.ok(out[0].isError && out[1].isError);
  assert.match(out[1].content, /unread/);
  assert.equal(actual, 'data\0data');
});

test('the model can see that the file has a BOM and exact edits preserve it', async t => {
  const { actual, out } = await script(t, [read(), edit], { text: '\ufeff' + original });
  assert.match(out[0].content, /UTF-8 byte order mark/);
  assert.equal(actual, '\ufeff' + original.replace('title', 'heading'));
});

test('replaceUnread must be a boolean, never a truthy string', async t => {
  const { actual, out } = await script(t, [read(2), { ...write, arguments: { ...write.arguments, replaceUnread: 'false' } }]);
  assert.equal(actual, original);
  assert.match(out[1].content, /boolean/);
});

test('a same-response empty read is no weaker than safely scaffolding a new file', async t => {
  const { actual, out } = await script(t, [[read(), write]], { text: '' });
  assert.equal(actual, 'replacement');
  assert.equal(out[1].isError, false);
});

test('refusal points to the gap that remains next turn after a queued page', async t => {
  const { actual, out } = await script(t, [read(1, 1), [read(2, 1), write], read(3), write]);
  assert.match(out[2].content, /offset=3/);
  assert.equal(actual, 'replacement');
});

test('a full read queued with a write does not have to run twice', async t => {
  const { actual, out } = await script(t, [[read(), write], write]);
  assert.ok(out[1].isError);
  assert.doesNotMatch(out[1].content, /offset=/);
  assert.equal(out[2].isError, false);
  assert.equal(actual, 'replacement');
});

for (const save of [false, true]) test('a summary discards coverage but keeps conflict detection, editor save=' + save, async t => {
  const llm = createScriptedProvider([{ toolCalls: [read()], usage: { input: 8192 } }, { text: 'Removed the text' },
    { toolCalls: [save ? regenerate : write] }, done]);
  const s = await fixture(t, { llm, agentConfig: context, compactTokenLimit: 5000,
    onToolEnd: async (_, name) => { if (save && name === 'tool:0:0') await fs.writeFile(file, 'editor'); } });
  const file = path.join(s.dir, 'example');
  await fs.writeFile(file, original);
  const r = s.start();
  assert.ok((await r.done).ok);
  const out = await receipts(s, r);
  assert.equal(out.length, 1);
  assert.equal(out[0].isError, true);
  assert.match(out[0].content, save ? /changed.*read/i : /context/i);
  assert.equal(await fs.readFile(file, 'utf8'), save ? 'editor' : original);
});

for (const seeded of [true, false]) test('legacy digests keep conflict protection without assuming full coverage, seeded=' + seeded, async () => {
  const hash = 'a'.repeat(64), file = 'example';
  const client = { async *readStream() {
    yield { value: { v: 1, type: 'replace', messages: [{ role: 'user', content: 'first' }], ...(seeded && { fileReads: [[file, hash]] }) } };
    if (!seeded) yield { value: { v: 1, type: 'append', message: { role: 'toolResult', toolName: 'read', toolCallId: 'old', content: 'excerpt' }, observation: [file, hash] } };
  } };
  const fileReads = new Map();
  await readAgentHistory(client, 'old', { forContinuation: true, fileReads });
  assert.equal(fileReads.get(file).digest, hash);
  assert.deepEqual(fileReads.get(file).pages, []);
});

test('a continuation with the file text intact retains full coverage', async t => {
  const llm = createScriptedProvider([{ toolCalls: [read()] }, done]);
  const s = await fixture(t, { llm, agentConfig: context });
  const file = path.join(s.dir, 'example');
  await fs.writeFile(file, original);
  const r = s.start();
  assert.ok((await r.done).ok);
  const fileReads = new Map(), messages = await readAgentHistory(s.runtime, r.workflowId, { forContinuation: true, fileReads });
  const next = s.start({ llm: createScriptedProvider([{ toolCalls: [write] }, done]), messages, fileReads, sessionId: r.sessionId });
  assert.ok((await next.done).ok);
  assert.equal((await receipts(s, next)).at(-1).isError, false);
  assert.equal(await fs.readFile(file, 'utf8'), 'replacement');
});

const segment = (byteOffset, byteLimit = 5, offset = 1) => ({ name: 'read', arguments: { path: 'example', offset, byteOffset, byteLimit } });
for (const [label, pages, ok] of [
  ['matching bytes', [segment(0), segment(5)], true],
  ['reverse order', [segment(5), segment(0)], true],
  ['overlapping', [segment(0, 7), segment(4, 6)], true],
  ['repeated', [segment(0), segment(0)], false],
  ['gap', [segment(0, 3), segment(4, 6)], false],
  ['tail', [segment(5)], false]
]) test('writer byte coverage, ' + label, async t => {
  const text = '0123456789\nlast';
  const { actual, out } = await script(t, [read(2), ...pages, write], { text });
  for (const page of out.slice(0, -1)) assert.equal(page.isError, false, page.content);
  assert.equal(out.at(-1).isError, !ok);
  if (!ok) assert.match(out.at(-1).content, /offset=1, byteOffset=\d+/);
  assert.equal(actual, ok ? 'replacement' : text);
});

test('a mutation cannot combine byte fragments across a save or use a queued segment to authorize itself', async t => {
  const text = '0123456789';
  const { out, actual } = await script(t, [segment(0), segment(5), write], {
    text, after: (file, step) => step === 'tool:0:0' && fs.writeFile(file, 'first56789')
  });
  assert.equal(actual, 'first56789');
  assert.match(out.at(-1).content, /byteOffset=0/);
  const pending = await script(t, [segment(0), [segment(5), write]], { text });
  assert.equal(pending.actual, text);
  assert.match(pending.out.at(-1).content, /same response|next turn/);
});

test('the first oversized line offers a usable recovery through observation and overwrite', async t => {
  const text = 'x'.repeat(51200) + '🌲' + 'y'.repeat(103) + '\nlast';
  const { actual, out } = await script(t, [read(), write, segment(0, 51200), segment(51200, 51200), read(2), write], { text });
  assert.equal(out[1].isError, true);
  assert.match(out[1].content, /byteOffset=0/);
  assert.equal(out.at(-1).isError, false);
  assert.equal(actual, 'replacement');
});

test('stable read-only pages reuse the index across turns but never share it across workflows',
  { skip: !['darwin', 'linux'].includes(process.platform) }, async t => {
  const size = 8 * 65536;
  const llm = () => createScriptedProvider([{ toolCalls: [read(2, 1)] }, { toolCalls: [read(8800, 1)] }, done]);
  const s = await fixture(t, { llm: llm(), agentConfig: { tools: ['read'], keywords: context.keywords } });
  const file = path.join(s.dir, 'example');
  await fs.writeFile(file, 'abcd123\n'.repeat(size / 8));
  let total = 0;
  const opened = [], open = fs.open;
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + 10000);
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args);
    if (args[0] !== file) return handle;
    const read = handle.read.bind(handle);
    handle.read = async (...params) => {
      const result = await read(...params);
      total += result.bytesRead;
      return result;
    };
    return handle;
  });
  for (const [i, tools] of [['one', ['read']], ['two', ['read']], ['writer', ['read', 'edit']]]) {
    const run = s.start({ instanceId: i, llm: llm(), agentConfig: { tools, keywords: context.keywords },
      onToolEnd: () => { opened.push(total); total = 0; } });
    assert.ok((await run.done).ok);
    const out = await receipts(s, run);
    assert.deepEqual(out.map(item => item.content.split('\n')[0]), ['abcd123', 'abcd123']);
  }
  assert.deepEqual(opened.map(n => n === size ? 'full' : n > 0 && n < 3 * 65536 ? 'part' : n),
    ['full', 'part', 'full', 'part', 'full', 'full']);
});

import { REFLECTION_SIZE } from '../../src/core/dreaming/reflection.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fixture } from './dreaming-reflection-fixtures.js';
import { createDreamingSources } from '../../src/core/dreaming-sources.js';

const hash = (b) => createHash('sha256').update(b).digest('hex');
test('reflection collects real Team corrections separately from assistant claims and exits without changing replay gates', (t) => {
  const f = fixture(t), file = f.team();
  const input = f.source.collectReflection();
  assert.deepEqual(f.source.collectReflection(), input);
  assert.equal(input.signals[0].role, 'user'); assert.match(input.signals[0].text, /^Correction:/);
  assert.ok(input.signals.some((s) => s.role === 'assistant' && s.text.includes('believe')));
  assert.ok(input.signals.some((s) => s.role === 'outcome' && s.text.includes('exit codes alone do not prove correctness')));
  for (const s of input.signals) {
    assert.match(s.runId, /^[a-f0-9]{64}$/); assert.equal(s.sources[0].sha256, hash(fs.readFileSync(file)));
    assert.equal(path.isAbsolute(s.sources[0].path), false);
  }
  const replay = createDreamingSources({ dataDir: f.dataDir, projectId: f.project.id }).collect();
  assert.ok(replay.episodes.every((e) => e.intervened || !e.attempts.length));
});

test('Pipeline uses original task, reply and check metadata with at most three original hashes per signal', (t) => {
  const f = fixture(t); f.pipe();
  const input = f.source.collectReflection(); assert.ok(input.signals.length >= 4);
  assert.ok(input.signals.some((s) => s.role === 'assistant'));
  assert.ok(input.signals.some((s) => s.role === 'outcome' && s.text.includes('check status: passed')));
  assert.doesNotMatch(JSON.stringify(input), /RAW TOOL BODY/);
  for (const s of input.signals) {
    assert.ok(s.sources.length <= 3);
    assert.ok(s.sources.some((r) => r.path.endsWith('/run.json')), 'demo provenance retained');
    for (const r of s.sources) assert.equal(r.sha256, hash(fs.readFileSync(path.join(f.dataDir, r.path))));
  }
});

test('reflection redacts known credentials, bearer tokens, private paths, URLs and terminal controls before truncation', (t) => {
  const f = fixture(t);
  f.team('private', [{ type: 'hitl_response', decision: 'feedback', feedback: 'known-secret-value Bearer bearer-private sk-1234567890abcdef token=private-token C:\\Users\\Alice\\file /etc/private \\u001b[31m https://user:pass@example.test/?key=private-url'.replace('\\u001b', '\u001b') }, { type: 'agent_tool', detail: 'RAW TOOL BODY' }]);
  const text = JSON.stringify(f.source.collectReflection());
  assert.doesNotMatch(text, /known-secret-value|bearer-private|1234567890abcdef|private-token|Alice|etc\/private|private-url|RAW TOOL BODY|\\u001b|\[31m/);
  assert.match(text, /redacted/);
});

test('four most recent completed runs and eight signals per run stay within the core input capacities', (t) => {
  const f = fixture(t);
  for (let i = 0; i < 6; i++) f.team('r' + i, Array.from({ length: 50 }, () => ({ type: 'hitl_response', decision: 'feedback', feedback: 'x'.repeat(400) })), `2026-11-${10 + i}T12:00:00.000Z`);
  const input = f.source.collectReflection(), groups = new Map();
  for (const s of input.signals) groups.set(s.runId, (groups.get(s.runId) ?? 0) + s.text.length);
  assert.equal(groups.size, 4); assert.ok(input.signals.length <= 32); assert.ok([...groups.values()].every((n) => n <= REFLECTION_SIZE.runChars));
  assert.ok(input.signals.every((s) => Date.parse(s.at) >= Date.parse('2026-11-12')));
  assert.ok(input.signals.some((s) => s.role === 'assistant')); assert.ok(input.signals.some((s) => s.role === 'outcome'));
});

test('demo/internal, redirected, missing, malformed, oversized and incomplete artifacts fail safely', (t) => {
  const f = fixture(t); f.pipe('demo0000', { demo: true }); f.pipe('internal', { internal: true });
  const bad = f.team('bad'); fs.appendFileSync(bad, '{');
  const big = f.team('big'); fs.writeFileSync(big, 'x'.repeat(2097153));
  const target = path.join(f.dir, 'external'); fs.mkdirSync(target); f.registry.createChat(f.project.id, { hiveDir: target });
  const link = f.team('linked'); fs.rmSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(target, path.dirname(link), process.platform === 'win32' ? 'junction' : 'dir');
  const result = f.source.collectReflection(); assert.deepEqual(result.signals, []); assert.ok(result.limitations.length);
  assert.doesNotMatch(JSON.stringify(result), /external|PRIVATE/);
  f.team('valid'); assert.ok(f.source.collectReflection().signals.length);
});

test('healthy Team and Pipeline without optional reply report no coverage loss', (t) => {
  const f = fixture(t); f.team(); const root = f.pipe();
  fs.unlinkSync(path.join(root, 'delivery/reply.json'));
  assert.deepEqual(f.source.collectReflection().limitations, []);
  f.write(path.join(root, 'delivery/reply.json'), '{broken');
  assert.ok(f.source.collectReflection().limitations.length);
});

test('canonical Team provenance rejects wrong identity, tampering, copies at other paths and redirected archives', async (t) => {
  const { createStorage } = await import('../../src/core/dreaming/storage.js');
  const f = fixture(t), archive = f.team('original');
  const storage = createStorage(f.dataDir, f.project.id), source = f.source.collectReflection().signals[0].sources[0];
  const bytes = fs.readFileSync(archive);
  assert.equal(storage.verify(source), true);
  const live = path.join(f.chat.hiveDir, 'events.jsonl');
  fs.copyFileSync(archive, live); fs.unlinkSync(archive);
  assert.equal(storage.verify(source), true, 'matching live original can resolve canonical archive locator');
  fs.writeFileSync(live, bytes.toString().replaceAll('original', 'different'));
  assert.equal(storage.verify(source), false, 'live fallback cannot name another run');
  fs.writeFileSync(live, bytes);
  const copy = f.team('copy'); fs.writeFileSync(copy, bytes);
  fs.unlinkSync(live);
  assert.equal(storage.verify(source), false, 'does not search copies by digest');
  assert.ok(!f.source.collectReflection().signals.some((s) => s.sources.some((r) => r.path === source.path)), 'archive directory must match journal identity');
  fs.writeFileSync(live, bytes);
  f.write(archive, bytes.toString() + '\n');
  assert.equal(storage.verify(source), false, 'an existing changed archive never falls back to matching live bytes');
  fs.rmSync(path.dirname(archive), { recursive: true });
  const outside = path.join(f.dir, 'elsewhere'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'events.jsonl'), bytes);
  fs.symlinkSync(outside, path.dirname(archive), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(storage.verify(source), false, 'unsafe canonical archive cannot fall back to live');
  for (const unsafe of [source.path.replace('/runs/original/', '/runs/../'), source.path.replace(f.project.id, 'other-project'), source.path.replace('/runs/original/', '/runs/original\\\\escape/')]) assert.equal(storage.verify({ ...source, path: unsafe }), false);
  assert.ok(f.source.collectReflection().limitations.length);
});

test('historical references are fully redacted before per-run excerpt budgeting', async (t) => {
  const { collectInput, redact } = await import('../../src/core/dreaming/reflection.js');
  const f = fixture(t);
  for (let i = 0; i < 5; i++) f.team('historical' + i, Array.from({ length: 3 }, () => ({ type: 'hitl_response', decision: 'feedback', feedback: 'E1 H2 '.repeat(170) })), `2026-11-${10 + i}T12:00:00.000Z`);
  const supplied = f.source.collectReflection(), groups = new Map();
  for (const s of supplied.signals) {
    assert.equal(redact(s.text), s.text);
    assert.doesNotMatch(s.text, /\b[EH]\d+\b/);
    groups.set(s.runId, (groups.get(s.runId) ?? 0) + s.text.length);
    for (const source of s.sources) assert.equal(source.sha256, hash(fs.readFileSync(path.join(f.dataDir, source.path))));
  }
  assert.equal(groups.size, 4);
  assert.ok([...groups.values()].every((n) => n <= REFLECTION_SIZE.runChars));
  assert.deepEqual(collectInput(supplied, () => true).signals, supplied.signals);
});

test('a realistic run keeps the full request and correction and most of the reply; exit codes share one outcome line', (t) => {
  const f = fixture(t);
  const request = 'Add CSV export to the reports page. ' + 'Keep German number formats and write tests. '.repeat(6);
  const feedback = 'Correction: never change the public API names; the mobile app depends on them. ' + 'Add aliases only. '.repeat(8);
  const reply = 'Done. ' + 'Added exportCsv() in the reports module; tests cover separators and umlauts. '.repeat(28);
  const file = f.events(path.join(f.chat.hiveDir, 'runs', 'csv', 'events.jsonl'), [
    { type: 'run_started', request }, { type: 'hitl_response', decision: 'feedback', feedback }, { type: 'run_reply', text: reply },
    ...Array.from({ length: 5 }, () => ({ type: 'agent_finished', agent: 'dwight', exitCode: 0 })), { type: 'run_finished', status: 'success' }], 'csv');
  assert.ok(fs.existsSync(file));
  const { signals } = f.source.collectReflection();
  const text = (role, start) => signals.find((s) => s.role === role && s.text.startsWith(start))?.text;
  assert.equal(text('user', 'Add CSV'), request.trim());
  assert.equal(text('user', 'Correction:'), feedback.trim());
  assert.ok(text('assistant', 'Done.').length >= 1400, 'reply is no longer cut to an even 1/8 share');
  const outcomes = signals.filter((s) => s.role === 'outcome');
  assert.equal(outcomes.length, 1); assert.match(outcomes[0].text, /success\. Last agent exit codes: 0, 0, 0/);
  assert.ok(signals.reduce((n, s) => n + s.text.length, 0) <= REFLECTION_SIZE.runChars);
});

test('gate verdicts reach reflection as assistant claims: the last failure and the final verdict only', (t) => {
  const f = fixture(t);
  f.events(path.join(f.chat.hiveDir, 'runs', 'gates', 'events.jsonl'), [
    { type: 'run_started', request: 'Add CSV export.' },
    { type: 'cycle_result', milestoneId: 'm1', cycle: 1, result: 'failed', failedCycles: 1, reason: 'The QA Tester reported [TEST_FAILED]: umlauts break the CSV encoding.' },
    { type: 'cycle_result', milestoneId: 'm1', cycle: 2, result: 'failed', failedCycles: 2, reason: 'The QA Tester reported [TEST_FAILED]: separator is a comma, expected semicolon.' },
    { type: 'cycle_result', milestoneId: 'm1', cycle: 3, result: 'passed', failedCycles: 0, reason: 'PASS: semicolon separator and UTF-8 BOM verified.' },
    { type: 'run_finished', status: 'success' }], 'gates');
  const gates = f.source.collectReflection().signals.filter((s) => s.text.startsWith('Gate report'));
  assert.deepEqual(gates.map((s) => [s.role, s.text]), [
    ['assistant', 'Gate report for m1 cycle 2: The QA Tester reported [TEST_FAILED]: separator is a comma, expected semicolon.'],
    ['assistant', 'Gate report for m1 cycle 3: PASS: semicolon separator and UTF-8 BOM verified.']]);
  assert.ok(f.source.collectReflection().signals.every((s) => s.role !== 'outcome' || !s.text.includes('Gate report')));
});

test('large chat and archive inventories retain current Team and Pipeline history', (t) => {
  const f = fixture(t), chats = path.dirname(path.dirname(f.chat.hiveDir));
  for (let i = 0; i < 129; i++) {
    const id = 'older' + i, dir = path.join(chats, id);
    f.write(path.join(dir, 'chat.json'), { id, projectId: f.project.id, engine: 'team', hiveDir: path.join(dir, 'hive') });
    f.team(id, [], '2026-01-02T03:04:05.000Z');
  }
  f.pipe();
  const latest = f.team('latest', [], '2026-11-24T05:04:00.000Z');
  fs.renameSync(latest, path.join(f.chat.hiveDir, 'events.jsonl'));
  fs.rmdirSync(path.dirname(latest));
  const { signals, limitations } = f.source.collectReflection();
  assert.ok(signals.some((s) => s.sources[0].path.includes('/latest/')));
  assert.ok(signals.some((s) => s.sources[0].path.endsWith('/status.json')));
  assert.equal(new Set(signals.map((s) => s.runId)).size, 4);
  assert.deepEqual(limitations, []);
});

test('each Team journal is read once per collection and actual timestamps decide when the budget fits', (t) => {
  const f = fixture(t), reads = new Map(), open = fs.openSync;
  for (let i = 0; i < 7; i++) {
    const date = new Date(Date.parse(f.at) + i * 3600000);
    const file = f.team('journal' + i, [{ type: 'agent_tool', detail: 'x'.repeat(1_930_000) }], date.toISOString());
    fs.utimesSync(file, date, (8 - i) * 1000);
  }
  t.mock.method(fs, 'openSync', function (file, ...args) {
    if (String(file).endsWith('/events.jsonl') || String(file).endsWith('\\events.jsonl')) reads.set(file, (reads.get(file) ?? 0) + 1);
    return open.call(this, file, ...args);
  });
  const { signals, limitations } = f.source.collectReflection();
  assert.deepEqual([...new Set(signals.map((s) => s.sources[0].path.split('/').at(-2)))], ['journal6', 'journal5', 'journal4', 'journal3']);
  assert.equal(reads.size, 7);
  assert.equal(Math.max(...reads.values()), 1);
  assert.deepEqual(limitations, []);
});

test('when complete history will not fit, read recently changed artifacts first and report the gap', (t) => {
  const f = fixture(t);
  for (let i = 0; i < 10; i++) {
    const date = new Date(Date.parse(f.at) + i * 3600000);
    const file = f.team('archive' + i, [{ type: 'agent_tool', detail: 'x'.repeat(1_930_000) }], date.toISOString());
    fs.utimesSync(file, date, date);
  }
  const { signals, limitations } = f.source.collectReflection();
  assert.deepEqual([...new Set(signals.map((s) => s.sources[0].path.split('/').at(-2)))], ['archive9', 'archive8', 'archive7', 'archive6']);
  assert.ok(limitations.length);
});

test('sort across UTC offsets and isolate malformed chats without hiding healthy ones', (t) => {
  const f = fixture(t);
  f.team('newer', [], '2026-10-01T04:30:00-03:00');
  for (let i = 0; i < 4; i++) f.team('older' + i, [], '2026-10-01T09:30:00+05:00');
  f.write(path.join(path.dirname(path.dirname(f.chat.hiveDir)), 'broken', 'chat.json'), '{');
  const { signals, limitations } = f.source.collectReflection();
  assert.equal(signals[0].at, '2026-10-01T07:30:00.000Z');
  assert.ok(limitations.length);
});

test('prefixed, quoted, overlapping and terminal-styled secrets are removed without erasing boolean results', async (t) => {
  const { createDreamingReflectionSources } = await import('../../src/core/dreaming-reflection-sources.js');
  const f = fixture(t);
  const env = { TEST_KEY: 'common-key', TEST_TOKEN: 'common-key-and-tail', TOKENIZERS_PARALLELISM: 'false' };
  const secret = 'DB_PASSWORD=local-value {"password":"json value", "oauth_token":"escaped\\"value"} common-key-and-tail common-\u001b[0mkey-and-tail ok=false';
  f.team('private', [{ type: 'hitl_response', decision: 'feedback', feedback: secret }]);
  const { signals } = createDreamingReflectionSources({ dataDir: f.dataDir, projectId: f.project.id, env }).collectReflection();
  assert.doesNotMatch(signals[0].text, /local-value|json value|escaped|value|common-key|and-tail/);
  assert.match(signals[0].text, /ok=false/);
});

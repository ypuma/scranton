// Exhaust each committed SQLite boundary of one real agent run. This opt-in
// verification deliberately exits child processes, never the main runner.
// Run from the repository root with Node 24. No network or provider required.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { startAgent, approveToolCall, readAgentHistory, readAgentOutput } from '../src/core/agent/index.js';
import { fileKey } from '../src/core/tools/file-observations.js';
import { createDurableRuntime } from '../src/core/durable/index.js';
import { getModel, createScriptedProvider } from '../src/core/llm/index.js';

// --veto interrupts a second fixture whose prepared edit loses its budget.
const veto = process.argv.includes('--veto');
// --steer injects a durable follow-up during a tool-free final answer.
const steer = process.argv.includes('--steer');
// --repeat submits an old verdict before approving a second, distinct write.
const repeat = process.argv.includes('--repeat');
// --saved creates a new file during approval. --stale replaces the file
// after an agent read but before approval of a full overwrite.
const saved = process.argv.includes('--saved'), stale = process.argv.includes('--stale');
// --missing re-observes deletion. --preserved edits beside an unseen IDE change.
const missing = process.argv.includes('--missing'), preserved = process.argv.includes('--preserved');
// --partial closes the last unread gap inside a write batch. --compact
// tests the same guard following a summary. --closing tries a final-turn write.
const partial = process.argv.includes('--partial'), compact = process.argv.includes('--compact'), closing = process.argv.includes('--closing');
// --segments covers one line in reverse, with two rejected replacements before approval.
const segments = process.argv.includes('--segments');
// --rescue exercises the summary retry after a context rejection, including lost partial reads.
const rescue = process.argv.includes('--rescue');
const summarize = compact || rescue;
// --retained requires the last exchange's coverage to survive replacement.
const retained = process.argv.includes('--retained');
// --retire removes that exchange only after the next model used it. The
// active pages must still authorize a write following any restart.
const retire = process.argv.includes('--retire');
const turns = partial || summarize || closing || segments || retained || retire;
const scenarios = { veto, steer, repeat, saved, stale, missing, preserved, partial, compact, closing, segments, rescue, retained, retire };
const flags = Object.keys(scenarios).filter(k => scenarios[k]).map(k => '--' + k);
assert.ok(flags.length <= 1, 'Run each scenario separately');
if (process.argv[2] !== '--child') assert.deepEqual(process.argv.slice(2), flags, 'Unknown recovery scenario');
const hint = 'Reconsider the original answer';
const root = resolve('.scratch/checkpoint-verification');
const script = fileURLToPath(import.meta.url);
const resultFile = directory => join(directory, 'outcome.json');

// Observe actual commits, including output from inside an uncommitted LLM step.
// A transaction that writes both history and its step counts only once.
function watch(stopAt) {
  const logged = [];
  let pending = [];
  const commit = () => {
    if (!pending.length) return;
    logged.push(pending.join('+'));
    pending = [];
    if (logged.length === stopAt) process.exit(77);
  };
  const { prepare, exec } = DatabaseSync.prototype;
  DatabaseSync.prototype.prepare = function (sql) {
    const statement = prepare.call(this, sql);
    const insert = /^INSERT (?:OR IGNORE )?INTO (workflows|operations|messages|streams|events)\b/.exec(sql);
    const complete = /^UPDATE workflows SET status='SUCCESS'/.test(sql);
    if (!insert && !complete) return statement;
    const run = statement.run.bind(statement);
    statement.run = (...args) => {
      const result = run(...args);
      if (result.changes) {
        pending.push(complete ? 'complete' : insert[1] === 'operations' ? args[2] : insert[1] === 'streams' ? args[1] : insert[1]);
        if (!this.isTransaction) commit();
      }
      return result;
    };
    return statement;
  };
  DatabaseSync.prototype.exec = function (sql) {
    const result = exec.call(this, sql);
    if (sql === 'COMMIT') commit();
    if (sql === 'ROLLBACK') pending = [];
    return result;
  };
  return logged;
}

async function verifyTurns(directory, runtime, log) {
  const effects = [];
  const file = 'example', original = 'original\nline two';
  const page = (offset, id) => ({ id, name: 'read', arguments: { path: file, offset, limit: 1 } });
  const piece = (byteOffset, id) => ({ id, name: 'read', arguments: { path: file, byteOffset, byteLimit: 4 } });
  const put = id => ({ id, name: 'write', arguments: { path: file, content: 'updated' } });
  const batches = closing ? [[page(2, 'tail')], [put('skipped')]]
    : retire ? [[page(1, 'a'), { id: 'bulk', name: 'read', arguments: { path: 'bulk' } }], [page(2, 'b')], [put('allowed')]]
    : retained ? [[{ id: 'whole', name: 'read', arguments: { path: file } }], [put('allowed')]]
    : segments ? [[page(2, 'tail'), piece(4, 'second')], [put('gap')], [piece(0, 'first'), put('unseen')], [put('allowed')]]
    : summarize ? [[put('unseen')], [page(1, 'head')], [put('gap')], [page(2, 'again')], [put('allowed')]]
    : [[page(2, 'tail')], [page(1, 'head'), put('unseen')], [put('allowed')]];
  const llm = { stream(model, ctx, options) {
    const n = ctx.messages.filter(m => m.role === 'assistant').length;
    const reduced = ctx.messages.some(m => String(m.content).includes('Checkpoint fixture'));
    const summary = String(ctx.messages.at(-1).content).includes('CONTEXT CHECKPOINT COMPACTION');
    const plain = rescue && String(ctx.messages.at(-1).content).includes('Plain text only, no tools');
    const before = summarize && !reduced && !summary && !plain;
    if (rescue && (summary || before && n)) {
      const bad = summary ? { toolCalls: [put('not-allowed')] } : { error: { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400 } };
      return createScriptedProvider([{ ...bad, usage: { input: 129, output: 13 } }]).stream(model, ctx, options);
    }
    if (retire && !summary && reduced && ctx.messages.some(m => m.toolCallId === 'consumed')) {
      assert.equal(n, 1);
      return createScriptedProvider([{ toolCalls: batches[0], usage: { input: 4000, output: 10 } }]).stream(model, ctx, options);
    }
    if ((retained || retire) && !summary && !reduced) {
      const first = [{ id: 'old', name: 'read', arguments: { path: 'archive' } }];
      const last = retire ? [{ id: 'consumed', name: 'read', arguments: { path: 'side' } }] : batches[0];
      return createScriptedProvider([{ toolCalls: n ? last : first, usage: { input: n ? 8192 : 50, output: 10 } }]).stream(model, ctx, options);
    }
    const calls = before ? [page(2, 'tail')] : batches[n];
    const response = plain || summary ? { text: 'Checkpoint fixture' } : calls ? { toolCalls: calls } : { text: 'Done [TASK_COMPLETE]' };
    if (closing && n === 1) assert.match(ctx.messages.at(-1).content, /final turn/);
    return createScriptedProvider([{ ...response, usage: { input: before ? 8192 : 50, output: 10 } }]).stream(model, ctx, options);
  } };
  const id = 'turns';
  const agent = startAgent({ workflowId: id, runId: id, cwd: directory, hiveDir: directory, runtime, overview: false,
    agentId: 'dwight', message: 'Inspect and verify.', model: getModel('openai', 'gpt-4o'), llm,
    agentConfig: { tools: ['read', 'write'], keywords: ['TASK_COMPLETE'] }, maxTurns: closing ? 2 : 8,
    approvals: { tools: ['write'], timeoutSeconds: 30 }, compactTokenLimit: 5000,
  });
  const { durationMs, ...result } = await agent.done;
  assert.equal(result.ok, !closing, JSON.stringify(result));
  const observations = new Map();
  const history = await readAgentHistory(runtime, id, { forContinuation: true, fileReads: observations });
  const digests = [...observations.values()];
  const output = await readAgentOutput(runtime, id);
  const steps = runtime.db.prepare('SELECT name FROM operations WHERE workflow=? ORDER BY position').all(id).map(row => row.name);
  const receipts = history.filter(m => m.role === 'toolResult');
  assert.deepEqual(receipts.map(r => [r.toolCallId, r.isError]), batches.flat().map(c => [c.id, ['skipped', 'unseen', 'gap'].includes(c.id)]));
  if (closing) {
    assert.match(receipts.at(-1).content, /final turn/);
    assert.equal(result.keyword, null);
    assert.deepEqual(digests[0].pages, [[2, 2]]);
  } else {
    const rejected = receipts.find(r => r.toolCallId === 'unseen')?.content;
    if (retire) {
      assert.equal(observations.get(fileKey(join(directory, 'side'))).forgotten, true);
      assert.equal(typeof observations.get(fileKey(join(directory, 'bulk'))), 'string');
      assert.deepEqual(steps.filter(name => /^compact:\d+:\d+$/.test(name)), ['compact:2:0']);
    } else if (retained) {
      assert.equal(receipts[0].content, original);
      assert.equal(steps.filter(name => name === 'compact:2:0').length, 1);
    } else if (summarize) {
      assert.match(rejected, /context.*offset=1/);
      assert.match(receipts.find(r => r.toolCallId === 'gap').content, /offset=2/);
    } else {
      if (segments) assert.match(receipts.find(r => r.toolCallId === 'gap').content, /offset=1, byteOffset=0/);
      assert.match(rejected, /same response/);
      assert.doesNotMatch(rejected, /offset=/);
    }
    if (retained) assert.equal(observations.get(fileKey(join(directory, 'archive'))).forgotten, true);
    assert.equal(observations.get(fileKey(join(directory, file))), createHash('sha256').update('updated').digest('hex'));
    assert.equal(result.keyword, 'TASK_COMPLETE');
    if (summarize) assert.ok(steps.some(name => name.startsWith('compact:')));
    if (rescue) {
      assert.equal(steps.filter(name => name === 'compact:1:0:text').length, 1);
      assert.equal(steps.filter(name => name === 'llm:1:compacted').length, 1);
      assert.doesNotMatch(JSON.stringify(history), /not-allowed/);
    }
  }
  const bytes = fs.readFileSync(join(directory, file), 'utf8');
  assert.equal(bytes, closing ? original : 'updated');
  effects.push(bytes);
  await runtime.shutdown();
  fs.writeFileSync(resultFile(directory), JSON.stringify({ log, outcome: { result, history, output, effects, steps, digests } }));
}

async function run(directory, stopAt) {
  const log = watch(stopAt);
  const markerDir = join(directory, 'markers');
  const runtime = await createDurableRuntime({ env: {}, hiveDir: directory, markerDir, executorId: 'offline', appVersion: 'verify-v1' });
  const effect = (type, value) => fs.appendFileSync(join(directory, 'effects'), JSON.stringify([type, value]) + '\n');
  const context = runtime.context.bind(runtime);
  runtime.context = id => {
    const wf = context(id);
    const timed = wf.setTimedEvent;
    wf.setTimedEvent = async (key, event) => {
      await timed(key, event);
      if (steer && event.phase === 'thinking' && event.detail.step === 'llm:1') {
        await runtime.send(id, { text: hint }, 'steer', 'revision');
      }
      if (event.phase === 'waiting_approval') {
        const { detail } = event;
        if (turns) {
          assert.equal(detail.callId, 'allowed');
          await approveToolCall(runtime, id, detail, true, 'fixture');
          return;
        }
        const second = repeat && detail.step === 'tool:1:0';
        assert.equal(detail.repeated, second ? true : undefined);
        if (second) {
          await runtime.send(id, { workflowId: id, step: 'tool:0:2', callId: detail.callId, approved: false }, 'tool_approval', 'late');
        }
        const pending = join(directory, 'denied');
        if (saved && !fs.existsSync(pending)) fs.writeFileSync(pending, 'editor version', { flag: 'wx' });
        await approveToolCall(runtime, id, detail, second || saved || stale || preserved || missing, 'fixture');
      }
    };
    return wf;
  };

  if (turns) return verifyTurns(directory, runtime, log);
  const shell = process.platform === 'win32' ? 'powershell' : 'bash';
  const calls = [
    ['read', { path: 'example' }],
    missing ? ['read', { path: 'example' }] : stale ? ['write', { path: 'example', content: 'must not run' }] : ['edit', { path: 'example', oldText: 'original', newText: 'updated' }],
    missing ? ['write', { path: 'example', content: 'recreated' }]
      : ['write', { path: preserved ? 'example' : 'denied', content: 'must not run' }],
    ['agent_chat', { to: 'qa', text: 'Ready to verify' }],
    [shell, { command: 'synthetic check' }],
    ['read', { path: 'example' }],
  ].map(([name, args], index) => ({ id: 'tool-' + index, name, arguments: args }));
  const again = { ...calls[2], arguments: { path: 'accepted', content: 'new request' } };
  const llm = { stream(model, ctx, options) {
    const first = !ctx.messages.some(m => m.role === 'assistant');
    const pending = steer && !ctx.messages.some(m => m.content === hint);
    const turn = first ? { text: 'Inspect and verify.', toolCalls: calls }
      : repeat && ctx.messages.filter(m => m.role === 'assistant').length === 1 ? { toolCalls: [again] }
      : { text: pending ? 'Draft [BLOCKED]' : 'Done [TASK_COMPLETE]' };
    return createScriptedProvider([{ ...turn, usage: { input: 50, output: 10 } }]).stream(model, ctx, options);
  } };
  const runner = startAgent({
    workflowId: 'verify', runId: 'verify', cwd: directory, hiveDir: directory, runtime, overview: false,
    agentId: 'dwight', message: 'Inspect and verify.', model: getModel('openai', 'gpt-4o'), llm,
    agentConfig: { tools: [...new Set(calls.map(c => c.name))], keywords: ['TASK_COMPLETE'] },
    approvals: { tools: ['write'], timeoutSeconds: 30 }, beforeTool() {}, beforeRequest() {}, async beforeMutation() {
      if (veto) throw Object.assign(new Error('Example budget exhausted'), { agentFailure: 'exit' });
    },
    onAssistantMessage: text => effect('answer', text),
    onUsage: info => effect('usage', info.usage),
    onTool: (info, step) => effect('begin', step),
    onToolEnd: (info, step) => {
      if (missing && step === 'tool:0:0') fs.rmSync(join(directory, 'example'), { force: true });
      if (preserved && step === 'tool:0:0') fs.writeFileSync(join(directory, 'example'), 'original\neditor version');
      if (stale && step === 'tool:0:0') fs.writeFileSync(join(directory, 'example'), 'editor version');
      effect('end', [step, info.tool, info.isError, info.uncertain, info.reason]);
    },
    onMessage(message) { effect('chat', message); return { ok: true, delivery: 'delivered' }; },
    sandbox: { spawn() {
      effect('shell', 'once');
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      queueMicrotask(() => { child.stdout.end('verified'); child.stderr.end(); child.emit('close', 0); });
      return child;
    } },
  });
  const { durationMs, ...result } = await runner.done;
  assert.equal(result.ok, !veto, JSON.stringify(result));
  if (veto) assert.deepEqual(result.failure, { kind: 'exit', message: 'Example budget exhausted' });
  assert.equal(result.keyword, veto ? null : 'TASK_COMPLETE');
  const id = runner.workflowId;
  const observations = new Map();
  const history = await readAgentHistory(runtime, id, { forContinuation: true, fileReads: observations });
  const digests = [...observations.values()];
  if (steer && !veto) {
    assert.equal(result.turns, 3);
    assert.deepEqual(history.at(-2), { role: 'user', content: hint });
    assert.equal(history.filter(m => m.content === hint).length, 1);
  }
  const output = await readAgentOutput(runtime, id);
  const state = await runtime.getEvent(id, 'agent_state');
  const steps = runtime.db.prepare('SELECT name FROM operations WHERE workflow=? ORDER BY position').all(id).map(row => row.name);
  const effects = fs.readFileSync(join(directory, 'effects'), 'utf8').trim().split('\n').map(JSON.parse);
  const toolResults = history.filter(message => message.role === 'toolResult');
  const expected = repeat ? [...calls, again] : calls;
  assert.deepEqual(toolResults.map(message => message.toolCallId), expected.map(call => call.id));
  const errors = veto ? [false, true, true, true, true, true]
    : missing ? [false, true, false, false, false, false]
    : saved || stale || preserved ? [false, stale, true, true, true, false]
      : [false, false, true, false, false, false, ...(repeat ? [false] : [])];
  assert.deepEqual(toolResults.map(message => message.isError), errors);
  assert.match(toolResults[0].content, /original/);
  if (veto) {
    for (const receipt of toolResults.slice(1)) assert.match(receipt.content, /^Not executed:/);
    assert.deepEqual(effects.at(-1), ['end', ['tool:0:1', 'edit', true, false, 'skipped']]);
  } else if (missing) {
    assert.match(toolResults[1].content, /ENOENT/);
    assert.equal(toolResults[5].content, 'recreated');
  } else if (saved || stale || preserved) {
    const index = stale ? 1 : 2;
    assert.match(toolResults[index].content, stale || preserved ? /changed.*read/i : /changed.*approval/i);
    assert.ok(effects.some(([event, fields]) => event === 'end' && fields[0] === 'tool:0:' + index && fields[4] === 'conflict'));
    for (const receipt of toolResults.slice(index + 1, 5)) assert.match(receipt.content, /^Not executed:/);
    assert.match(toolResults[5].content, stale || preserved ? /editor version/ : /updated/);
  } else assert.match(toolResults[5].content, /updated/);
  if (repeat) assert.equal(fs.readFileSync(join(directory, 'accepted'), 'utf8'), 'new request');
  assert.equal(state.phase, 'done');
  assert.equal(fs.readFileSync(join(directory, 'example'), 'utf8'), missing ? 'recreated' : preserved ? 'updated\neditor version'
    : stale ? 'editor version' : veto ? 'original\n' : 'updated\n');
  if (saved) assert.equal(fs.readFileSync(join(directory, 'denied'), 'utf8'), 'editor version');
  else assert.equal(fs.existsSync(join(directory, 'denied')), false);
  assert.equal(effects.filter(([name]) => name === 'chat').length, veto || saved || stale || preserved ? 0 : 1);
  assert.equal(effects.filter(([name]) => name === 'shell').length, veto || saved || stale || preserved ? 0 : 1);
  if (fs.existsSync(markerDir)) assert.deepEqual(fs.readdirSync(markerDir), []);
  await runtime.shutdown();
  fs.writeFileSync(resultFile(directory), JSON.stringify({ log, outcome: { result, history, output, effects, steps, digests } }));
}

if (process.argv[2] === '--child') {
  await run(process.argv[3], Number(process.argv[4]));
} else {
  fs.mkdirSync(root, { recursive: true });
  const attempt = stop => {
    const dir = fs.mkdtempSync(join(root, 'verify-'));
    try {
      if (retire) {
        fs.writeFileSync(join(dir, 'side'), 'abc'.repeat(1900));
        fs.writeFileSync(join(dir, 'bulk'), 'XYZ'.repeat(2000));
      }
      if (retained || retire) fs.writeFileSync(join(dir, 'archive'), 'prior '.repeat(1000));
      fs.writeFileSync(join(dir, 'example'), turns ? 'original\nline two' : 'original\n');
      for (const point of stop ? [stop, 0] : [0]) {
        const child = spawnSync(process.execPath, [script, '--child', dir, String(point), ...flags], {
          encoding: 'utf8', timeout: 15000, env: { ...process.env, SCRANTON_FAKE_MODE: '0',
            PI_CODING_AGENT_DIR: join(dir, 'pi'), SCRANTON_CREDENTIALS_DIR: join(dir, 'credentials') },
        });
        assert.equal(child.status, point ? 77 : 0, 'commit ' + stop + '\n' + child.stderr);
      }
      return JSON.parse(fs.readFileSync(resultFile(dir), 'utf8'));
    } finally { fs.rmSync(dir, { force: true, recursive: true }); }
  };
  const { log, outcome } = attempt(0);
  assert.ok(log.length > (veto || closing ? 20 : 30) && log.at(-1) === 'complete');
  let matched = 0;
  for (let point = 1; point <= log.length; point++) {
    assert.deepEqual(attempt(point).outcome, outcome, 'Interrupted after ' + point + ' at ' + log[point - 1]);
    matched++;
  }
  assert.equal(matched, log.length);
  console.log(JSON.stringify({ node: process.version, ...scenarios, commits: log.length, matched,
    operations: outcome.steps.length, effects: outcome.effects.length,
    checksum: createHash('sha256').update(JSON.stringify(outcome)).digest('hex'), log }, null, 2));
}

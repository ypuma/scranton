// Disposable project and fake provider. Run "node evidence/verify-dreaming.mjs"
// with optional VERIFY_APP_ROOT to load another build of the same API.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

const self = fileURLToPath(import.meta.url);
const base = resolve('.scratch/dreaming-verification');
const source = (file) => pathToFileURL(resolve(process.env.VERIFY_APP_ROOT ?? '.', 'src/core', file));
const { createDreaming } = await import(source('dreaming/index.js'));
const { createProjectRegistry } = await import(source('projects.js'));
const hash = (value) => createHash('sha256').update(value).digest('hex');
const model = 'fixture/scripted', at = '2026-11-15T12:00:00.000Z';
const file = 'projects/sample/chats/chat/hive/source.json';
const signal = { id: hash('signal'), runId: hash('run'), role: 'user', text: 'Keep tests offline.', at, sources: [{ path: file, sha256: hash('source') }] };
const answer = { text: JSON.stringify({ summary: 'A preference.', operations: [{ action: 'add', type: 'feedback', targetIds: [],
  title: 'Testing', text: 'Prefer offline tests.', reason: 'User preference.', evidence: [{ signalId: signal.id, quote: signal.text }] }] }),
usage: { inputTokens: 10, outputTokens: 30 } };
const make = (dataDir, completeReflection = async () => answer) => createDreaming({
  dataDir, projectId: 'sample', now: () => Date.parse(at), collect: () => ({ episodes: [], limitations: [] }),
  collectReflection: () => ({ signals: [signal], limitations: [] }), completeReflection
});

function cutAt(index) {
  let seq = 0;
  const trace = [], writing = new Map();
  function point(name) {
    trace.push(name);
    if (++seq === index) process.exit(77);
  }
  for (const op of ['openSync', 'writeFileSync', 'fsyncSync', 'closeSync', 'renameSync', 'linkSync', 'unlinkSync']) {
    const original = fs[op];
    fs[op] = function (...args) {
      const [first, second] = args;
      const name = op === 'renameSync' || op === 'linkSync' ? basename(second) : op === 'unlinkSync' ? basename(first)
        : op === 'openSync' ? (second === 'wx' && !first.endsWith('.sqlite') ? basename(first) : '') : writing.get(first);
      if (name) point('before ' + op + ' ' + name);
      const result = original.apply(this, args);
      if (op === 'openSync' && name) writing.set(result, name);
      if (op === 'closeSync') writing.delete(first);
      if (name) point('after ' + op + ' ' + name);
      return result;
    };
  }
  return trace;
}

async function change(api, action) {
  switch (action) {
    case 'generate': return api.propose({ model });
    case 'apply': return api.applyProposal(api.status().reflection.proposal.id);
    case 'reject': return api.rejectProposal(api.status().reflection.proposal.id);
    case 'rollback': return api.rollback();
    case 'settings': return api.configure({ enabled: true });
    default: throw Error('Unknown action');
  }
}

function projection(value) {
  const { enabled, reflection: r, diary, reflectionModel, canRollback } = value;
  return JSON.stringify([enabled, reflectionModel, canRollback, r.state, r.memory, r.proposal?.operations, diary]);
}

function bootstrap(dir) {
  fs.mkdirSync(join(dir, file, '..'), { recursive: true });
  fs.writeFileSync(join(dir, file), 'source');
  return make(dir);
}

async function trial(dir, action, index) {
  const api = bootstrap(dir);
  if (action !== 'settings') api.configure({ reflectionModel: model });
  if (!['settings', 'generate'].includes(action)) await api.propose();
  const prior = projection(api.status());
  const trace = cutAt(index);
  const next = projection(await change(api, action));
  process.stdout.write(JSON.stringify({ trace, prior, next }));
}

function invoke(dir, action, index) {
  const result = spawnSync(process.execPath, [self, 'trial', dir, action, String(index)], { timeout: 10000, encoding: 'utf8' });
  assert.equal(result.status, index ? 77 : 0, String(result.error ?? result.stderr).slice(0, 300));
  return result.stdout;
}

async function verifyCut(dir, action, prior, next) {
  const api = make(dir);
  const value = api.status();
  assert.equal(value.state, 'idle', 'stuck owner');
  const current = projection(value);
  let interrupted = false;
  if (action === 'generate' && value.reflection.state === 'failed') {
    assert.equal(value.reflection.error, 'Reflection interrupted.');
    assert.equal(value.reflection.memory.length, 0);
    assert.equal(value.reflection.proposal, null);
    interrupted = true;
  } else assert.ok(current === prior || current === next, 'torn authority');
  if (current === prior || interrupted) {
    const fresh = await change(api, action);
    assert.equal(projection(fresh), next, 'retry disagrees');
  }
  if (action === 'generate') {
    api.rejectProposal(api.status().reflection.proposal.id);
    assert.throws(() => api.propose({ model }), { status: 409 });
  }
  api.configure({ intervalMinutes: 45 });
  assert.equal(make(dir).status().intervalMinutes, 45);
  return interrupted;
}

async function exercise(dir, action) {
  const { prior, next, trace } = JSON.parse(invoke(dir, action, 0));
  const result = { action, cuts: trace.length, passed: 0, interrupted: 0, failures: {} };
  for (let i = 1; i <= trace.length; i++) {
    fs.rmSync(dir, { force: true, recursive: true });
    invoke(dir, action, i);
    try {
      if (await verifyCut(dir, action, prior, next)) result.interrupted++;
      result.passed++;
    } catch (error) {
      const key = trace[i - 1].replace(/[a-f0-9-]{36}\.tmp/, 'file.tmp') + ' ' + error.message.split('\n')[0].slice(0, 80);
      result.failures[key] = (result.failures[key] ?? 0) + 1;
    }
  }
  console.log(JSON.stringify(result));
  return result.passed === result.cuts;
}

async function waitingOwner(dataDir, projectId) {
  const registry = createProjectRegistry({ dataDir });
  const api = registry.dreaming(projectId, { completeReflection: ({ signal }) => new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve({ text: '{"summary":"","operations":[]}', usage: null }), { once: true });
    process.send('waiting');
  }) });
  const result = await api.propose({ model });
  await api.close();
  process.send(result.reflection.state);
}

async function race(dir, kind) {
  const workspace = join(dir, 'workspace'), dataDir = join(dir, 'data');
  fs.mkdirSync(workspace, { recursive: true });
  const registry = createProjectRegistry({ dataDir });
  const { id } = registry.addProject({ name: 'Test', workspace });
  const chat = registry.createChat(id), archive = join(chat.hiveDir, 'runs', 'earlier');
  fs.mkdirSync(archive, { recursive: true });
  const events = [{ type: 'run_started', request: 'Keep tests offline.', maxFailedCycles: 3 }, { type: 'run_finished', status: 'success' }];
  fs.writeFileSync(join(archive, 'events.jsonl'), events.map((e, i) => JSON.stringify({ ...e, v: 1, runId: 'earlier', ts: at, seq: i + 1 })).join('\n') + '\n');
  let calls = 0;
  const dream = registry.dreaming(id, { completeReflection: async () => { calls++; throw Error('fixture retry'); } });
  dream.configure({ enabled: true, reflectionEnabled: true, reflectionModel: model });
  const child = fork(self, ['owner', dataDir, id], { silent: true, timeout: 8000, killSignal: 'SIGKILL' });
  let message = '';
  child.stderr.on('data', (b) => { message += b; });
  const exited = once(child, 'exit');
  try {
    assert.equal(await Promise.race([once(child, 'message').then(([value]) => value), exited.then(() => 'early exit')]), 'waiting', message.slice(0, 200));
    const running = dream.status();
    assert.equal(running.reflection.state, 'running');
    assert.throws(() => dream.propose(), { status: 409 });
    for (const deleteHistory of [false, true]) assert.throws(() => registry.removeProject(id, { deleteHistory }), { status: 409 });
    if (kind === 'cancel') {
      const settled = once(child, 'message');
      assert.equal(dream.cancelReflection(running.revision).cancelRequested, true);
      assert.equal(await Promise.race([settled.then(([value]) => value), exited.then(() => 'early exit')]), 'cancelled');
    } else child.kill('SIGKILL');
    await exited;
    const authority = join(dataDir, 'projects', id, 'dreaming/state.json');
    const before = fs.readFileSync(authority);
    const observed = dream.status();
    assert.equal(observed.reflection.state, kind === 'cancel' ? 'cancelled' : 'failed');
    if (kind === 'kill') {
      assert.equal(observed.reflection.error, 'Reflection interrupted.');
      assert.throws(() => dream.propose({ model }, observed.revision, true), { status: 409 });
    }
    assert.deepEqual(fs.readFileSync(authority), before);
    assert.equal(calls, 0);
    assert.equal((await dream.propose({ model })).reflection.state, 'failed');
    assert.throws(() => dream.propose(), { status: 409 });
    assert.equal(calls, 1);
    registry.removeProject(id, { deleteHistory: true });
    assert.throws(() => dream.configure({ enabled: true }), { status: 404 });
    assert.equal(fs.existsSync(join(dataDir, 'projects', id)), false);
    console.log(JSON.stringify({ kind, overlap: 'refused', removal: 'refused during generation', retries: calls, staleWriter: 'refused' }));
  } finally {
    child.kill('SIGKILL');
    await exited;
    await dream.close();
  }
}

async function verify(actions) {
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(join(base, 'trial-'));
  let ok = true;
  try {
    assert.ok(actions.length);
    for (const action of actions) {
      if (['kill', 'cancel'].includes(action)) await race(join(dir, action), action);
      else if (!await exercise(join(dir, action), action)) ok = false;
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  if (!ok) process.exitCode = 1;
}

const [mode, dir, action, index] = process.argv.slice(2);
if (mode === 'trial' || mode === 'owner') {
  assert.ok(resolve(dir).startsWith(join(base, 'trial-')));
  if (mode === 'trial') await trial(dir, action, Number(index));
  else await waitingOwner(dir, action);
} else {
  const actions = process.argv.slice(2);
  assert.ok(actions.every((a) => ['generate', 'settings', 'apply', 'reject', 'rollback', 'kill', 'cancel'].includes(a)));
  await verify(actions.length ? actions : ['settings', 'generate', 'apply', 'reject', 'rollback', 'kill', 'cancel']);
}

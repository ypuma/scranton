import '../core/isolation-test-root.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createProjectRegistry } from '../../src/core/projects.js';
import { startVisualizerServer } from '../../src/server/visualizer-server.js';

const key = 'test-pipeline-key-never-expose-79cc48';
async function setup(t, { cap = 2, slow = 0, command, suspend = false, fail = false, env = {} } = {}) {
  const base = path.resolve('.scratch/pipeline/chat-node/tests'); fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'http-'));
  const changes = { SCRANTON_PIPELINE_COMMAND: command ?? JSON.stringify([process.execPath, path.resolve('tools/fake-pipeline.js')]), SCRANTON_PIPELINE_WORKSPACE_ROOT: path.join(dir, 'workspaces'), FAKE_PIPELINE_SLOW_MS: String(slow), FAKE_PIPELINE_SUSPEND: suspend ? '1' : '0', FAKE_PIPELINE_FAIL: fail ? '1' : '0', PYTHONPYCACHEPREFIX: path.join(dir, 'bytecode'), TEMP: path.join(dir, 'tmp'), TMP: path.join(dir, 'tmp'), TMPDIR: path.join(dir, 'tmp'), ...env };
  fs.mkdirSync(changes.TEMP);
  const previous = Object.fromEntries(Object.keys(changes).map((k) => [k, process.env[k]])); Object.assign(process.env, changes);
  const dataDir = path.join(dir, 'data'), workspace = path.join(dir, 'source'); fs.mkdirSync(workspace);
  const registry = createProjectRegistry({ dataDir }), project = registry.addProject({ name: 'Pipeline', workspace });
  const chats = [registry.createChat(project.id, { engine: 'pipeline' }), registry.createChat(project.id, { engine: 'pipeline' }), registry.createChat(project.id)];
  const auth = { listAccounts: () => [{ id: 'openai', label: 'OpenAI', kind: 'api_key', status: 'signed_in' }, { id: 'anthropic', label: 'Subscription', kind: 'oauth', status: 'signed_in' }], listModels: async () => ({ providers: [{ id: 'openai', models: [{ id: 'gpt-4o', name: 'Test model' }] }] }), resolveAuth: async () => ({ type: 'api_key', key }), close() {} };
  const server = await startVisualizerServer({ dataDir, publicDir: dir, port: 0, maxConcurrentRuns: cap, control: { auth } });
  t.after(async () => { await server.close(); for (const [k, v] of Object.entries(previous)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } fs.rmSync(dir, { recursive: true, force: true }); });
  const responses = [];
  async function req(url, body) {
    const r = await fetch(server.url + url, { method: body === undefined ? 'GET' : 'POST', headers: { 'X-Scranton-Client': '1', 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); responses.push(text); return { code: r.status, value: JSON.parse(text) };
  }
  async function waitDocker() {
    const deadline = Date.now() + 10000;
    do {
      const r = await req('/api/pipeline');
      if (!r.value.sandbox?.docker.pending) return r;
      await sleep(30);
    } while (Date.now() < deadline);
    assert.fail('Docker capability did not finish');
  }
  const route = (i = 0) => `/api/projects/${project.id}/chats/${chats[i].id}`;
  const runRoute = (id, i = 0) => `${route(i)}/pipeline/runs/${id}`;
  async function wait(id, status, i = 0) {
    const deadline = Date.now() + 30000; let r;
    do { r = await req(runRoute(id, i)); if (r.code === 200 && r.value.status?.status === status && !r.value.live) return r.value; await sleep(30); } while (Date.now() < deadline);
    assert.fail(`Pipeline did not reach ${status}: ${JSON.stringify(r)}`);
  }
  const start = async (body = { task: 'Demo', demo: true }, i = 0) => { const r = await req(`${route(i)}/pipeline/runs`, body); assert.equal(r.code, 202, JSON.stringify(r)); return r.value.runId; };
  const decide = (id, s, decision = 'approve') => req(`${runRoute(id)}/decision`, { gate: s.pending.gate, digest: s.pending.digest, decision });
  return { dir, dataDir, registry, project, chats, server, responses, req, waitDocker, route, runRoute, wait, start, decide };
}

test('Pipeline HTTP happy path, exact gates, summaries, artifacts, incremental events and removal', async (t) => {
  const f = await setup(t);
  const capability = (await f.req('/api/pipeline')).value;
  assert.equal(capability.available, true); assert.equal(capability.source, 'env'); assert.equal(capability.models[1].supported, true);
  const detect = await f.req(`/api/projects/${f.project.id}/pipeline/detect`, {});
  assert.equal(detect.code, 200); assert.equal(detect.value.checks[0].command, 'node --test "a b.js"'); assert.equal(detect.value.setup[0].command, 'npm ci'); assert.equal(detect.value.setup[0].network, true);
  assert.equal((await f.req(`/api/projects/${f.project.id}/chats`, { engine: 'bogus' })).code, 400);
  assert.equal((await f.req(`/api/projects/${f.project.id}/chats`, { title: 'New', engine: 'pipeline' })).value.chat.engine, 'pipeline');
  const id = await f.start(), first = await f.wait(id, 'awaiting_approval');
  assert.equal(first.status.pending.gate, 'plan'); assert.equal(first.plan.steps.length, 1);
  assert.equal((await f.req('/api/control')).value.pendingHuman, 1);
  assert.equal((await f.req('/api/projects')).value.projects[0].chats[0].status, 'needs_human');
  assert.equal((await f.req(`${f.route()}/pipeline/runs`, { task: 'again', demo: true })).code, 409);
  assert.equal((await f.req(`${f.runRoute(id)}/decision`, { gate: 'plan', decision: 'approve', digest: '0'.repeat(64) })).code, 409);
  assert.equal((await f.req(`${f.runRoute(id)}/decision`, { gate: 'delivery', decision: 'approve', digest: first.status.pending.digest })).code, 409);
  assert.equal((await f.req(`/api/projects/${f.project.id}/chats/remove`, { id: f.chats[0].id })).code, 409);
  assert.equal((await f.req('/api/projects/remove', { id: f.project.id, deleteHistory: true })).code, 409);
  assert.equal((await f.req(`${f.runRoute(id)}/decision`, { gate: 'plan', digest: first.status.pending.digest, decision: 'approve', comment: '-x' })).code, 202);
  const second = await f.wait(id, 'awaiting_approval'); assert.equal(second.status.pending.gate, 'delivery');
  assert.equal(second.review.verdict, 'approve');
  assert.equal((await f.req(`${f.runRoute(id)}?after=${first.lastSeq}`)).value.events.every((e) => e.seq > first.lastSeq), true);
  assert.equal((await f.req(`${f.runRoute(id)}?after=no`)).code, 400);
  assert.match((await f.req(`${f.runRoute(id)}/artifacts/diff`)).value.content, /fixed/);
  assert.equal((await f.req(`${f.runRoute(id)}/artifacts/config.json`)).code, 404);
  assert.equal((await f.req(`${f.runRoute(id)}/artifacts/%2e%2e%2fconfig.json`)).code, 404);
  assert.equal((await f.decide(id, second.status)).code, 202);
  const done = await f.wait(id, 'succeeded'); assert.equal(done.status.delivery.applied, true);
  assert.equal((await f.req('/api/control')).value.pendingHuman, 0);
  assert.equal((await f.req('/api/projects')).value.projects[0].chats[0].status, 'done');
  assert.match((await f.req(`${f.runRoute(id)}/artifacts/report`)).value.content, /succeeded/);
  const allocation = path.join(f.dir, 'workspaces', `.scranton-sandbox-allocation-${id}.json`);
  const otherAllocation = path.join(f.dir, 'workspaces', '.scranton-sandbox-allocation-unrelated.json');
  fs.writeFileSync(allocation, '{}'); fs.writeFileSync(otherAllocation, '{}');
  assert.equal((await f.req(`/api/projects/${f.project.id}/chats/remove`, { id: f.chats[0].id })).code, 200);
  assert.equal(fs.existsSync(path.join(f.dir, 'workspaces', id)), false);
  assert.equal(fs.existsSync(allocation), false);
  assert.equal(fs.existsSync(otherAllocation), true);
  assert.equal(fs.existsSync(path.join(f.dataDir, 'projects', f.project.id, 'chats', f.chats[0].id, 'pipeline')), false);
});

test('a project chat admits either engine and a pending Pipeline gate blocks Team', async (t) => {
  const f = await setup(t);
  for (const suffix of ['/chat', '/hitl', '/stop', '/release', '/runs/stop', '/runs/release']) {
    const r = await f.req(f.route() + suffix, {}); assert.equal(r.code, 409); assert.equal(r.value.error, 'This chat uses the pipeline engine');
  }
  assert.deepEqual((await f.req(f.route(2) + '/pipeline')).value.runs, []);
  const id = await f.start({ task: 'demo', demo: true }, 2);
  const gate = await f.wait(id, 'awaiting_approval', 2);
  const team = { request: 'Coordinate multiple agents', demo: { scenario: 'happy', delayMs: 1 }, sandbox: 'host', trustedHost: true };
  const blocked = await f.req(f.route(2) + '/runs', team);
  assert.equal(blocked.code, 409, JSON.stringify(blocked));
  assert.match(blocked.value.error, /non-terminal Pipeline run/);
  const reject = await f.req(f.runRoute(id, 2) + '/decision', { gate: 'plan', digest: gate.status.pending.digest, decision: 'reject' });
  assert.equal(reject.code, 202);
  await f.wait(id, 'rejected', 2);
  const started = await f.req(f.route(2) + '/runs', team);
  assert.equal(started.code, 202, JSON.stringify(started));
  const chat = f.registry.getChat(f.project.id, f.chats[2].id);
  assert.equal(chat.engine, undefined);
  assert.equal(chat.mixed, true);
  assert.equal((await f.req(`${f.route(2)}/pipeline/runs`, { task: 'while Team runs', demo: true })).code, 409);
  assert.equal((await f.req(`/api/projects/${f.project.id}/chats/remove`, { id: chat.id })).code, 409);
  assert.equal((await f.req(f.runRoute(id, 2))).value.status.status, 'rejected');
  const deadline = Date.now() + 30000;
  while ((await f.req(f.route(2) + '/control')).value.run && Date.now() < deadline) await sleep(30);
  const teamRuns = (await f.req(f.route(2) + '/runs')).value.runs;
  assert.equal(teamRuns.length, 1);
  const followup = await f.start({ task: 'Fix the parser test', demo: true }, 2);
  await f.wait(followup, 'awaiting_approval', 2);
  const summary = (await f.req('/api/projects')).value.projects[0].chats.find(row => row.id === chat.id);
  assert.deepEqual([summary.engine, summary.mixed, summary.runs], ['pipeline', true, 3]);
  assert.equal((await f.req(f.route(2) + '/runs')).value.runs[0].runId, teamRuns[0].runId);
  for (const body of [{ task: '', demo: true }, { task: 'x', nope: 1 }, { task: 'x', sandbox: { mode: 'host', trustHost: false } }, { task: 'x', sandbox: { mode: 'docker', nope: true } }, { task: 'x', checks: [{ id: 't', kind: 'test', command: 'node', key }] }, { task: 'x', checks: [{ id: 't', kind: 'invalid', command: 'node' }] }]) assert.ok([400, 409].includes((await f.req(f.route() + '/pipeline/runs', body)).code));
});

test('Pipeline concurrency cap counts live invocations, not approval gates; cancel running and waiting', async (t) => {
  const f = await setup(t, { cap: 1, slow: 500 });
  const id = await f.start();
  assert.equal((await f.req(f.route(1) + '/pipeline/runs', { task: 'two', demo: true })).code, 429);
  assert.equal((await f.req('/api/control')).value.running, 1);
  await sleep(100);
  assert.equal((await f.req(f.runRoute(id) + '/cancel', {})).code, 202);
  await f.wait(id, 'cancelled');
  const other = await f.start(undefined, 1); await f.wait(other, 'awaiting_approval', 1);
  const next = await f.start(); await f.wait(next, 'awaiting_approval');
  assert.deepEqual((await f.req('/api/app/busy')).value, { running: 0, waitingForHuman: 2 });
  assert.equal((await f.req(`${f.route(2)}/runs`, { demo: { scenario: 'happy', delayMs: 5000 } })).code, 202);
  assert.deepEqual((await f.req('/api/app/busy')).value, { running: 1, waitingForHuman: 2 });
  assert.equal((await f.req(`${f.route(2)}/runs/stop`, {})).code, 202);
  const deadline = Date.now() + 30000;
  let team;
  do {
    team = (await f.req(`${f.route(2)}/control`)).value;
    if (!team.run && team.lastExit) break;
    await sleep(30);
  } while (Date.now() < deadline);
  assert.equal(team.run, null);
  assert.equal(team.lastExit?.exitCode, 130, team.lastExit?.outputTail ?? 'Team demo did not exit');
  assert.deepEqual((await f.req('/api/app/busy')).value, { running: 0, waitingForHuman: 2 });
  assert.equal((await f.req(f.runRoute(next) + '/cancel', {})).code, 202); await f.wait(next, 'cancelled');
  assert.equal((await f.req(f.runRoute(other, 1) + '/cancel', {})).code, 202); await f.wait(other, 'cancelled', 1);
});

for (const gate of ['plan', 'delivery']) test(`Pipeline cancellation survives the ${gate} gate owner handoff`, { timeout: 45000 }, async (t) => {
  const base = path.resolve('.scratch/pipeline/cancel-race/tests'); fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'gate-')), barrier = path.join(dir, 'barrier'), ack = path.join(dir, 'cancel.json');
  t.after(() => fs.writeFileSync(barrier + '.release', ''));
  const f = await setup(t, { env: { FAKE_PIPELINE_GATE_BARRIER: barrier, FAKE_PIPELINE_GATE_BARRIER_NAME: gate, FAKE_PIPELINE_CANCEL_ACK: ack } });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const until = async (predicate) => {
    const deadline = Date.now() + 10000;
    while (!predicate() && Date.now() < deadline) await sleep(10);
    assert.ok(predicate(), 'Forced gate/cancel handoff did not arrive');
  };
  const id = await f.start();
  if (gate === 'delivery') {
    const plan = await f.wait(id, 'awaiting_approval');
    assert.equal((await f.decide(id, plan.status)).code, 202);
  }
  await until(() => fs.existsSync(barrier + '.ready'));
  const waiting = (await f.req(f.runRoute(id))).value;
  assert.equal(waiting.status.status, 'awaiting_approval');
  assert.equal(waiting.live, true);
  assert.equal((await f.req(f.runRoute(id) + '/cancel', {})).code, 202);
  await until(() => fs.existsSync(ack));
  assert.deepEqual(JSON.parse(fs.readFileSync(ack)), { status: 'awaiting_approval', ownerAlive: true });
  fs.writeFileSync(barrier + '.release', '');
  const statusFile = path.join(f.dataDir, 'projects', f.project.id, 'chats', f.chats[0].id, 'pipeline/runs', id, 'status.json');
  await until(() => JSON.parse(fs.readFileSync(statusFile)).status === 'cancelled');
  const done = await f.wait(id, 'cancelled');
  assert.equal(done.status.pending, null);
  assert.equal(done.launchError, null);
  assert.equal(done.events.filter((e) => e.type === 'run_finished').length, 1);
});

test('Pipeline failed cancellation stays viewable, stops automatic retries and permits an explicit retry', async (t) => {
  const base = path.resolve('.scratch/pipeline/cancel-error/tests'); fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'retry-')), invocations = path.join(dir, 'invocations.jsonl');
  const f = await setup(t, { env: { FAKE_PIPELINE_LAUNCH_ERROR: 'cancel', FAKE_PIPELINE_INVOCATIONS: invocations, SCRANTON_TEST_SECRET: 'Unsafe shim arguments: change the command' } });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const id = await f.start(), gate = await f.wait(id, 'awaiting_approval');
  const runDir = path.join(f.dataDir, 'projects', f.project.id, 'chats', f.chats[0].id, 'pipeline/runs', id);
  const errorFile = path.join(runDir, 'cancel.error.json');
  const cancels = () => fs.readFileSync(invocations, 'utf8').trim().split('\n').map(JSON.parse).filter((args) => args[0] === 'cancel').length;
  // Reconcile a durable request left by an owner that has already exited at a gate.
  fs.writeFileSync(path.join(runDir, 'cancel.requested'), '');
  const failed = await f.req(f.runRoute(id));
  assert.equal(failed.code, 200);
  assert.deepEqual(failed.value.status, gate.status);
  assert.match(failed.value.cancelError.message, /unsafe_shim_arguments/);
  assert.match(failed.value.cancelError.message, /\[REDACTED\]/);
  assert.equal(fs.readFileSync(errorFile, 'utf8').includes(process.env.SCRANTON_TEST_SECRET), false);
  assert.match(failed.value.cancelError.message, /cancel again to retry/);
  assert.ok(Number.isFinite(Date.parse(failed.value.cancelError.failedAt)));
  assert.deepEqual(JSON.parse(fs.readFileSync(errorFile)), failed.value.cancelError);
  assert.equal(cancels(), 1);
  for (let i = 0; i < 4; i++) {
    const poll = await f.req(f.runRoute(id));
    assert.equal(poll.code, 200);
    assert.equal(cancels(), 1, 'Polling must not launch another cancel process');
    assert.deepEqual(poll.value.cancelError, failed.value.cancelError);
    assert.deepEqual(poll.value.status, gate.status);
  }
  assert.equal(cancels(), 1, 'Polling must not launch another cancel process');
  process.env.FAKE_PIPELINE_LAUNCH_ERROR = '';
  assert.equal((await f.req(f.runRoute(id) + '/cancel', {})).code, 202);
  const done = await f.wait(id, 'cancelled');
  assert.equal(done.cancelError, null);
  assert.equal(done.launchError, null);
  assert.equal(fs.existsSync(errorFile), false);
  assert.equal(cancels(), 2);
  assert.equal(done.status.pending, null);
  assert.equal(done.events.filter((e) => e.type === 'run_finished').length, 1);
});

test('Pipeline credentials only reach environment; config, events and HTTP never contain the literal key', async (t) => {
  const f = await setup(t);
  const models = Object.fromEntries(['planner', 'implementer', 'reviewer'].map((r) => [r, { provider: 'openai', model: 'gpt-4o' }]));
  const id = await f.start({ task: 'Fix safely', models, sandbox: { mode: 'host', trustHost: true }, checks: [{ id: 'test', kind: 'test', command: 'node --test "test file.js"' }], setup: [{ id: 'setup', command: 'node -v', network: false }], review: false });
  const gate = await f.wait(id, 'awaiting_approval');
  const base = path.join(f.dataDir, 'projects', f.project.id, 'chats', f.chats[0].id, 'pipeline');
  const cfg = fs.readFileSync(path.join(base, 'requests', id + '.json'), 'utf8');
  assert.equal(cfg.includes(key), false); assert.match(cfg, /SCRANTON_PIPELINE_KEY_PLANNER/);
  assert.deepEqual(JSON.parse(cfg).checks[0].argv, ['node', '--test', 'test file.js']);
  assert.equal(fs.readFileSync(path.join(base, 'runs', id, 'config.json'), 'utf8').includes(key), false);
  assert.equal(fs.readFileSync(path.join(base, 'runs', id, 'events.jsonl'), 'utf8').includes(key), false);
  await f.req(f.runRoute(id) + '/artifacts/plan'); await f.req('/api/pipeline');
  assert.equal(f.responses.join('\n').includes(key), false);
  assert.equal((await f.decide(id, gate.status, 'reject')).code, 202); await f.wait(id, 'rejected');
});

test('Pipeline suspended resumes; stale running normalizes through status; project history removes workspaces', async (t) => {
  const f = await setup(t, { suspend: true });
  const id = await f.start(); await f.wait(id, 'suspended');
  const statusFile = path.join(f.dataDir, 'projects', f.project.id, 'chats', f.chats[0].id, 'pipeline/runs', id, 'status.json');
  const status = JSON.parse(fs.readFileSync(statusFile)); status.status = 'running'; fs.writeFileSync(statusFile, JSON.stringify(status));
  assert.equal((await f.req(f.runRoute(id))).value.status.status, 'suspended');
  process.env.FAKE_PIPELINE_SUSPEND = '0';
  assert.equal((await f.req(f.runRoute(id) + '/resume', {})).code, 202);
  const gate = await f.wait(id, 'awaiting_approval');
  assert.equal((await f.req(f.runRoute(id) + '/resume', {})).code, 409);
  await f.decide(id, gate.status, 'reject'); await f.wait(id, 'rejected');
  assert.equal((await f.req('/api/projects/remove', { id: f.project.id, deleteHistory: true })).code, 200);
  assert.equal(fs.existsSync(path.join(f.dir, 'workspaces', id)), false);
});

test('Pipeline unavailable returns capability reason and start 503; optional routes still authorize', async (t) => {
  const f = await setup(t, { command: JSON.stringify([path.resolve('.scratch/pipeline/lane-n/no-python.exe')]) });
  const cap = (await f.req('/api/pipeline')).value;
  assert.equal(cap.available, false); assert.ok(cap.reason);
  assert.equal(cap.sandbox.native.available, false);
  assert.match(cap.sandbox.native.reason, /engine is not available/);
  assert.equal((await f.req(f.route() + '/pipeline/runs', { task: 'demo', demo: true })).code, 503);
  assert.equal((await fetch(f.server.url + '/api/pipeline')).status, 403);
});

test('Pipeline server close ends parent guard and waits for a live child to suspend', async (t) => {
  const f = await setup(t, { slow: 60000 }); const id = await f.start();
  let status;
  for (let i = 0; i < 100; i++) { const r = await f.req(f.runRoute(id)); if (r.code === 200) { status = r.value.status; break; } await sleep(20); }
  assert.equal(status.status, 'running');
  await f.server.close();
  const file = path.join(f.dataDir, 'projects', f.project.id, 'chats', f.chats[0].id, 'pipeline/runs', id, 'status.json');
  assert.equal(JSON.parse(fs.readFileSync(file)).status, 'suspended');
  assert.throws(() => process.kill(status.pid, 0));
});

test('real Pipeline demo over HTTP traverses both gates', async (t) => {
  const python = path.resolve('.scratch/pipeline/venv/Scripts/python.exe');
  if (!fs.existsSync(python) || !fs.existsSync('engine/src/scranton_pipeline/__main__.py')) { t.skip('Development Python runtime or Pipeline engine entrypoint is not present yet'); return; }
  const f = await setup(t, { command: JSON.stringify([python, '-m', 'scranton_pipeline']) });
  const id = await f.start(); const plan = await f.wait(id, 'awaiting_approval');
  assert.equal(plan.status.pending.gate, 'plan'); assert.equal((await f.decide(id, plan.status)).code, 202);
  const delivery = await f.wait(id, 'awaiting_approval'); assert.equal(delivery.status.pending.gate, 'delivery');
  assert.equal((await f.decide(id, delivery.status)).code, 202); await f.wait(id, 'succeeded');
  assert.match((await f.req(f.runRoute(id) + '/artifacts/report')).value.content, /succeeded/i);
});

test('Pipeline failure reaches terminal status; event pages and named artifacts stay bounded', async (t) => {
  const f = await setup(t, { fail: true }); const id = await f.start();
  const failed = await f.wait(id, 'failed'); assert.equal(failed.status.failure.code, 'fake_failure');
  assert.equal((await f.req('/api/projects')).value.projects[0].chats[0].status, 'failed');
  assert.match(failed.status.checks[0].output_tail, /Unsafe shim/);
  assert.equal((await f.req(f.runRoute(id) + '/artifacts/diff')).value.content, 'partial green diff');
  const runDir = path.join(f.dataDir, 'projects', f.project.id, 'chats', f.chats[0].id, 'pipeline/runs', id);
  fs.writeFileSync(path.join(runDir, 'events.jsonl'), Array.from({ length: 510 }, (_, i) => JSON.stringify({ seq: i + 1, run_id: id, type: 'warning', data: {} })).join('\n') + '\n{"seq":511');
  const page = (await f.req(f.runRoute(id))).value;
  assert.equal(page.events.length, 500); assert.equal(page.lastSeq, 500);
  const next = (await f.req(f.runRoute(id) + '?after=500')).value;
  assert.equal(next.events.length, 10); assert.equal(next.lastSeq, 510);
  fs.writeFileSync(path.join(runDir, 'delivery/report.md'), 'x'.repeat(1024 * 1024 + 10));
  const report = (await f.req(f.runRoute(id) + '/artifacts/report')).value;
  assert.equal(report.content.length, 1024 * 1024); assert.equal(report.truncated, true);
  for (const suffix of ['/artifacts/..%5cconfig.json', '/artifacts/%2fconfig.json', '/artifacts/report-json/extra']) assert.equal((await f.req(f.runRoute(id) + suffix)).code, 404);
  process.env.FAKE_PIPELINE_FAIL = '0';
  const nextId = await f.start(); assert.notEqual(nextId, id); const gate = await f.wait(nextId, 'awaiting_approval');
  await f.decide(nextId, gate.status, 'reject'); await f.wait(nextId, 'rejected');
});

test('Pipeline launch errors survive restart without a run directory and later success clears invocation errors', async (t) => {
  const f = await setup(t);
  const models = Object.fromEntries(['planner', 'implementer', 'reviewer'].map((r) => [r, { provider: 'openai', model: 'gpt-4o' }]));
  fs.rmSync(f.project.workspace, { recursive: true });
  const id = await f.start({ ...hostRun, task: 'Deleted source' });
  let r;
  for (let i = 0; i < 200; i++) { r = await f.req(f.runRoute(id)); if (r.value.launchError) break; await sleep(20); }
  assert.equal(r.code, 200); assert.equal(r.value.status, null); assert.equal(r.value.live, false);
  assert.equal(r.value.launchError.code, 2); assert.match(r.value.launchError.message, /Unsafe shim arguments/);
  const base = path.join(f.dataDir, 'projects', f.project.id, 'chats', f.chats[0].id, 'pipeline');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(base, 'requests', id + '.error.json'))), r.value.launchError);
  const { createPipelineSupervisor } = await import('../../src/core/pipeline-supervisor.js');
  const fresh = createPipelineSupervisor({ dataDir: f.dataDir });
  assert.equal((await fresh.inspect(f.chats[0], id)).launchError.code, 2);
  assert.equal(fresh.list(f.chats[0]).runs[0].status, 'failed');
  const next = await f.start(), gate = await f.wait(next, 'awaiting_approval');
  const old = process.env.FAKE_PIPELINE_LAUNCH_ERROR; process.env.FAKE_PIPELINE_LAUNCH_ERROR = 'resume';
  try {
    await f.decide(next, gate.status);
    for (let i = 0; i < 200; i++) { r = await f.req(f.runRoute(next)); if (r.value.launchError) break; await sleep(20); }
    assert.equal(r.value.launchError.code, 2); assert.equal(r.value.status.status, 'awaiting_approval');
  } finally { if (old === undefined) delete process.env.FAKE_PIPELINE_LAUNCH_ERROR; else process.env.FAKE_PIPELINE_LAUNCH_ERROR = old; }
  await f.decide(next, gate.status, 'reject');
  assert.equal((await f.wait(next, 'rejected')).launchError, null);
  assert.equal(fs.existsSync(path.join(base, 'requests', next + '.error.json')), false);
});

test('Pipeline untrusted diff paths and run IDs cannot escape run or workspace directories', async (t) => {
  const f = await setup(t, { fail: true }), id = await f.start(); await f.wait(id, 'failed');
  const base = path.join(f.dataDir, 'projects', f.project.id, 'chats', f.chats[0].id, 'pipeline');
  const file = path.join(base, 'runs', id, 'status.json'), status = JSON.parse(fs.readFileSync(file));
  const victim = path.join(f.dir, 'victim'); fs.mkdirSync(victim); fs.writeFileSync(path.join(victim, 'secret'), 'keep');
  status.artifacts.diff = path.join(victim, 'secret'); status.run_id = '..\\victim'; fs.writeFileSync(file, JSON.stringify(status));
  assert.equal((await f.req(f.runRoute(id) + '/artifacts/diff')).code, 403);
  const link = path.join(base, 'runs', id, 'escape'); fs.symlinkSync(victim, link, 'junction');
  status.artifacts.diff = path.join(link, 'secret'); fs.writeFileSync(file, JSON.stringify(status));
  assert.equal((await f.req(f.runRoute(id) + '/artifacts/diff')).code, 403);
  // Plant a matching malicious launch record too: removal must use the directory ID, not status content.
  fs.writeFileSync(path.join(base, 'victim.json.launch.json'), JSON.stringify({ workspaceRoot: path.join(f.dir, 'workspaces') }));
  assert.equal((await f.req(`/api/projects/${f.project.id}/chats/remove`, { id: f.chats[0].id })).code, 200);
  assert.equal(fs.readFileSync(path.join(victim, 'secret'), 'utf8'), 'keep');
  assert.equal(fs.existsSync(path.join(f.dir, 'workspaces', id)), false);
});

test('Pipeline command validation names exact row and field using the engine ID rule', async (t) => {
  const f = await setup(t);
  const valid = { id: 'Test_1-ok', kind: 'test', command: 'node' };
  for (const [field, value] of [['id', 'test.id'], ['kind', 'bad'], ['command', 'node "'], ['timeoutSec', 0], ['required', 'yes'], ['scope', 'bad'], ['unknown', 1]]) {
    const r = await f.req(f.route() + '/pipeline/runs', { task: 'x', checks: [valid, { ...valid, id: 'other' }, { ...valid, id: 'last', [field]: value }] });
    assert.equal(r.code, 400); assert.match(r.value.error, new RegExp(`^checks\\[2\\]\\.${field}:`));
  }
  const r = await f.req(f.route() + '/pipeline/runs', { task: 'x', setup: [{ id: 'bad.id', command: 'npm ci' }] });
  assert.equal(r.code, 400); assert.match(r.value.error, /^setup\[0\]\.id:/);
});

const models = Object.fromEntries(['planner', 'implementer', 'reviewer'].map((r) => [r, { provider: 'openai', model: 'gpt-4o' }]));
const hostRun = { task: 'Feature fixture', models, sandbox: { mode: 'host', trustHost: true } };
async function waitBuild(f, state) {
  let sandbox;
  for (let i = 0; i < 200; i++) {
    sandbox = (await f.req('/api/pipeline')).value.sandbox;
    if (sandbox.build.state === state) return sandbox;
    await sleep(20);
  }
  assert.fail(`Build did not reach ${state}: ${JSON.stringify(sandbox)}`);
}

test('Pipeline replans and parallelSteps validate named fields and generate exact config defaults and bounds', async (t) => {
  const f = await setup(t);
  for (const [field, bad] of [['replans', [-1, 4, 1.5, '1', null, true, {}, []]], ['parallelSteps', [0, 5, 1.5, '2', null, false, {}, []]]]) {
    for (const value of bad) {
      const r = await f.req(f.route() + '/pipeline/runs', { task: 'x', demo: true, [field]: value });
      assert.equal(r.code, 400); assert.match(r.value.error, new RegExp(`^${field}:`));
    }
  }
  for (const values of [{}, { replans: 0, parallelSteps: 1 }, { replans: 3, parallelSteps: 4 }]) {
    const id = await f.start({ ...hostRun, ...values }), gate = await f.wait(id, 'awaiting_approval');
    const cfg = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'projects', f.project.id, 'chats', f.chats[0].id, 'pipeline/requests', id + '.json')));
    assert.deepEqual(cfg.limits, { max_replans: values.replans ?? 1 });
    assert.deepEqual(cfg.execution, { max_parallel_steps: values.parallelSteps ?? 1 });
    await f.decide(id, gate.status, 'reject'); await f.wait(id, 'rejected');
  }
});

test('Pipeline sandbox capability handles daemon absent, image missing and older engines without 500', async (t) => {
  for (const env of [{}, { FAKE_PIPELINE_DOCKER_ABSENT: '1' }, { FAKE_PIPELINE_IMAGE_MISSING: '1' }, { FAKE_PIPELINE_OLD_ENGINE: '1' }]) await t.test(JSON.stringify(env), async (t) => {
    const f = await setup(t, { env }), r = await f.waitDocker(), s = r.value.sandbox;
    assert.equal(r.code, 200); assert.equal(r.value.available, true);
    assert.deepEqual(s.build, { state: 'idle', startedAt: null, finishedAt: null, tail: '' });
    const available = !env.FAKE_PIPELINE_DOCKER_ABSENT && !env.FAKE_PIPELINE_OLD_ENGINE;
    assert.equal(s.docker.available, available); assert.equal(s.image.present, available && !env.FAKE_PIPELINE_IMAGE_MISSING);
    assert.equal(s.docker.version, available ? 'fake-docker-1' : null);
    if (env.FAKE_PIPELINE_OLD_ENGINE) assert.match(s.docker.reason, /upgrade/);
    else { assert.equal(s.dockerImage, 'scranton-pipeline-sandbox:fake-1'); assert.equal(s.image.name, s.dockerImage); }
    if (!available) { assert.ok(s.docker.reason); assert.equal((await f.req('/api/pipeline/sandbox/build', {})).code, 503); }
  });
});

test('Pipeline Docker runs re-probe cached capability and refuse missing daemon or named image up front', async (t) => {
  const f = await setup(t, { env: { FAKE_PIPELINE_DOCKER_ABSENT: '0', FAKE_PIPELINE_IMAGE_MISSING: '0' } });
  assert.equal((await f.waitDocker()).value.sandbox.image.present, true);
  process.env.FAKE_PIPELINE_IMAGE_MISSING = '1';
  const missing = await f.req(f.route() + '/pipeline/runs', { task: 'x', models, sandbox: { mode: 'docker', image: 'custom:image' } });
  assert.equal(missing.code, 409); assert.match(missing.value.error, /image is missing: custom:image/);
  process.env.FAKE_PIPELINE_DOCKER_ABSENT = '1';
  const daemon = await f.req(f.route() + '/pipeline/runs', { task: 'x', models, sandbox: { mode: 'docker' } });
  assert.equal(daemon.code, 409); assert.match(daemon.value.error, /Docker daemon/);
  assert.equal((await f.req(f.route() + '/pipeline')).value.runs.length, 0);
  process.env.FAKE_PIPELINE_DOCKER_ABSENT = '0'; process.env.FAKE_PIPELINE_IMAGE_MISSING = '0';
  const id = await f.start({ task: 'Docker fake only', models, sandbox: { mode: 'docker' } }), gate = await f.wait(id, 'awaiting_approval');
  const cfg = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'projects', f.project.id, 'chats', f.chats[0].id, 'pipeline/requests', id + '.json')));
  assert.equal(cfg.sandbox.docker.image, 'scranton-pipeline-sandbox:fake-1');
  await f.decide(id, gate.status, 'reject'); await f.wait(id, 'rejected');
});

test('Pipeline sandbox build authorizes, validates, serializes, bounds and redacts output, then succeeds', async (t) => {
  const f = await setup(t, { env: { FAKE_PIPELINE_BUILD_SLOW_MS: '800', FAKE_PIPELINE_BUILD_OUTPUT: 'x'.repeat(9000) + '\npassword=private-value Bearer private-bearer sk-fakecredential123\n' + key, OPENAI_API_KEY: key } });
  assert.equal((await fetch(f.server.url + '/api/pipeline/sandbox/build', { method: 'POST', body: '{}' })).status, 403);
  assert.equal((await f.req('/api/pipeline/sandbox/build', { image: 'other' })).code, 400);
  const wrongOrigin = await fetch(f.server.url + '/api/pipeline/sandbox/build', { method: 'POST', headers: { 'X-Scranton-Client': '1', Origin: 'https://untrusted.test', 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(wrongOrigin.status, 403);
  const malformed = await fetch(f.server.url + '/api/pipeline/sandbox/build', { method: 'POST', headers: { 'X-Scranton-Client': '1', 'Content-Type': 'application/json' }, body: '{' });
  assert.equal(malformed.status, 400);
  const pair = await Promise.all([f.req('/api/pipeline/sandbox/build', {}), f.req('/api/pipeline/sandbox/build', {})]);
  assert.deepEqual(pair.map((r) => r.code).sort(), [202, 409]);
  const running = (await f.req('/api/pipeline')).value.sandbox.build;
  assert.equal(running.state, 'running'); assert.ok(running.startedAt); assert.equal(running.finishedAt, null);
  const done = (await waitBuild(f, 'succeeded')).build;
  assert.ok(done.finishedAt); assert.ok(Buffer.byteLength(done.tail) <= 8192); assert.match(done.tail, /built/);
  for (const secret of [key, 'private-value', 'private-bearer', 'sk-fakecredential123']) assert.equal(f.responses.join('\n').includes(secret), false);
  assert.match(done.tail, /REDACTED/);
});

test('Pipeline sandbox failed builds retain final diagnostics and permit retry', async (t) => {
  const f = await setup(t, { env: { FAKE_PIPELINE_BUILD_FAIL: '1' } });
  assert.equal((await f.req('/api/pipeline/sandbox/build', {})).code, 202);
  const failed = (await waitBuild(f, 'failed')).build;
  assert.match(failed.tail, /Fake build failed/); assert.ok(failed.finishedAt);
  assert.equal((await f.req('/api/pipeline/sandbox/build', {})).code, 202);
  await waitBuild(f, 'failed');
});

test('Pipeline server close kills the sandbox build child', async (t) => {
  const base = path.resolve('.scratch/pipeline/chat-node/tests'); fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'build-')), file = path.join(dir, 'build.pid');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = await setup(t, { env: { FAKE_PIPELINE_BUILD_SLOW_MS: '60000', FAKE_PIPELINE_BUILD_PID_FILE: file } });
  assert.equal((await f.req('/api/pipeline/sandbox/build', {})).code, 202);
  for (let i = 0; i < 200 && !fs.existsSync(file); i++) await sleep(20);
  const pid = Number(fs.readFileSync(file, 'utf8')); fs.rmSync(file);
  await f.server.close(); assert.throws(() => process.kill(pid, 0));
});

test('Pipeline revised plan gates use the new pending digest and preserve replan events and fields', async (t) => {
  const f = await setup(t, { env: { FAKE_PIPELINE_REPLAN: '1' } });
  const id = await f.start({ ...hostRun, replans: 1, approvals: { plan: 'auto_low_risk' } }), first = await f.wait(id, 'awaiting_approval');
  assert.equal(first.status.progress.plan_revision, 0); assert.equal(first.status.progress.replans_left, 1);
  await f.decide(id, first.status);
  const second = await f.wait(id, 'awaiting_approval');
  assert.equal(second.status.pending.gate, 'plan'); assert.equal(second.status.pending.revision, 1);
  assert.equal(second.status.pending.replan_reason, 'step_blocked: Fake step blocked'); assert.deepEqual(second.status.pending.risk_flags, ['replan']);
  assert.equal(second.status.progress.plan_revision, 1); assert.equal(second.status.progress.replans_left, 0);
  assert.notEqual(first.status.pending.digest, second.status.pending.digest);
  assert.equal((await f.decide(id, first.status)).code, 409);
  assert.deepEqual(second.events.filter((e) => ['replan_requested', 'replanned'].includes(e.type)).map((e) => e.data), [{ code: 'step_blocked', message: 'Fake step blocked', scope: 's1' }, { revision: 1 }]);
  await f.decide(id, second.status);
  const delivery = await f.wait(id, 'awaiting_approval'); assert.equal(delivery.status.pending.gate, 'delivery');
  await f.decide(id, delivery.status); await f.wait(id, 'succeeded');
  const off = await f.start({ ...hostRun, replans: 0 }), gate = await f.wait(off, 'awaiting_approval');
  await f.decide(off, gate.status); const failed = await f.wait(off, 'failed');
  assert.equal(failed.events.some((e) => e.type === 'replanned'), false);
});

test('Pipeline parallel lane snapshots and additive wave events pass through without filtering', async (t) => {
  const f = await setup(t, { env: { FAKE_PIPELINE_PARALLEL: '1', FAKE_PIPELINE_LANE_MS: '400' } });
  const id = await f.start({ ...hostRun, parallelSteps: 2 }), gate = await f.wait(id, 'awaiting_approval');
  assert.equal(gate.plan.steps.length, 2); await f.decide(id, gate.status);
  const seen = new Set(); let done;
  for (let i = 0; i < 200; i++) {
    const r = await f.req(f.runRoute(id));
    for (const lane of r.value.status.progress.lanes) { assert.equal(r.value.status.phase, 'implement'); seen.add(lane.state); assert.deepEqual(Object.keys(lane), ['step_id', 'title', 'state', 'attempt']); }
    if (!r.value.live && r.value.status.pending?.gate === 'delivery') { done = r.value; break; }
    await sleep(20);
  }
  assert.deepEqual([...seen], ['running', 'passed', 'merged']); assert.equal(done.status.progress.steps_done, 2); assert.deepEqual(done.status.progress.lanes, []);
  assert.deepEqual(done.events.filter((e) => /^(wave|lane)_/.test(e.type)).map((e) => [e.type, e.data]), [
    ['wave_started', { wave: 1, steps: ['s1', 's2'] }], ['lane_started', { lane: 's1' }], ['lane_started', { lane: 's2' }],
    ['lane_finished', { lane: 's1', status: 'passed' }], ['lane_finished', { lane: 's2', status: 'passed' }], ['wave_merged', { wave: 1, merged: ['s1', 's2'], failed: [] }]
  ]);
  await f.decide(id, done.status); await f.wait(id, 'succeeded');
  const sequential = await f.start(hostRun), first = await f.wait(sequential, 'awaiting_approval');
  await f.decide(sequential, first.status); const last = await f.wait(sequential, 'awaiting_approval');
  assert.equal(last.events.some((e) => e.type === 'wave_started'), false);
  await f.decide(sequential, last.status); await f.wait(sequential, 'succeeded');
});

test('Pipeline demoScenario validation names the field before launching', async (t) => {
  const f = await setup(t);
  for (const body of [
    ...['unknown', '', null, false, 1, {}, []].map((demoScenario) => ({ demo: true, demoScenario })),
    { demoScenario: 'basic' }, { demo: false, demoScenario: 'replan' }, { demoScenario: 'evidence' }, { demo: false, demoScenario: 'evidence' }
  ]) {
    const r = await f.req(f.route() + '/pipeline/runs', { task: 'Demo', ...body });
    assert.equal(r.code, 400); assert.match(r.value.error, /^demoScenario:/);
  }
  assert.deepEqual((await f.req(f.route() + '/pipeline')).value.runs, []);
});

test('Pipeline demos pass exact scenario and sandbox argv and retain scenarios across resumes', async (t) => {
  const f = await setup(t);
  for (const demoScenario of [undefined, 'basic', 'replan', 'parallel', 'evidence']) {
    for (const sandbox of [undefined, { mode: 'host' }, { mode: 'scranton', windowsMode: 'strict' }, { mode: 'docker' }, { mode: 'docker', image: 'custom/demo:v2' }]) {
      const scenario = demoScenario ?? 'basic', mode = sandbox?.mode ?? 'scranton', windowsMode = sandbox?.windowsMode ?? 'low';
      const id = await f.start({ task: 'Ignored demo task', demo: true, demoScenario, sandbox, delivery: 'patch', models: null, checks: 'ignored', setup: 'ignored', approvals: null, review: 'ignored', replans: 0, parallelSteps: 1 });
      const first = await f.wait(id, 'awaiting_approval');
      const runRoot = path.join(f.dataDir, 'projects', f.project.id, 'chats', f.chats[0].id, 'pipeline/runs');
      const image = mode === 'docker' ? sandbox.image ?? 'scranton-pipeline-sandbox:fake-1' : null;
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(runRoot, id, 'argv.json'))), [
        'demo', '--run-root', runRoot, '--run-id', id, '--workspace-root', path.join(f.dir, 'workspaces'), '--delivery', 'patch',
        '--scenario', scenario, '--sandbox', mode, ...(image ? ['--image', image] : []), ...(mode === 'scranton' ? ['--windows-mode', windowsMode] : []), '--parent-guard'
      ]);
      assert.deepEqual(first.status.sandbox, mode === 'scranton' ? { mode, image: null, isolated: true, windows_mode: windowsMode, backend: windowsMode === 'low' ? 'low-integrity' : 'appcontainer', check_network: windowsMode === 'low' ? 'allow' : 'none', setup_network: false } : { mode, isolated: mode === 'docker', image, isolation: mode === 'host' ? 'No OS isolation.' : 'Docker container with read-only root and no network for checks; shares the Docker VM kernel; workspace mounted read-write; setup commands with network can reach the internet and local services (including host.docker.internal).', setup_network: false });
      assert.equal(first.status.task, 'Fix the demo');
      assert.equal(first.plan.steps.length, scenario === 'parallel' ? 2 : 1);
      await f.decide(id, first.status);
      if (scenario === 'replan') {
        const revised = await f.wait(id, 'awaiting_approval');
        assert.equal(revised.status.pending.revision, 1);
        assert.ok(revised.events.some((e) => e.type === 'replanned'));
        await f.decide(id, revised.status);
      }
      const done = await f.wait(id, 'succeeded');
      assert.equal(done.events.some((e) => e.type === 'wave_started'), scenario === 'parallel');
      assert.equal(done.events.some((e) => e.type === 'replanned'), scenario === 'replan');
    }
  }
});

test('Pipeline Docker demos freshly check daemon and image while host demos need no trust', async (t) => {
  const f = await setup(t, { env: { FAKE_PIPELINE_IMAGE_MISSING: '0', FAKE_PIPELINE_DOCKER_ABSENT: '0' } });
  assert.equal((await f.waitDocker()).value.sandbox.image.present, true);
  process.env.FAKE_PIPELINE_IMAGE_MISSING = '1';
  for (const image of [undefined, 'missing/demo:v2']) {
    const r = await f.req(f.route() + '/pipeline/runs', { task: 'Demo', demo: true, sandbox: { mode: 'docker', image } });
    assert.equal(r.code, 409); assert.match(r.value.error, /Docker image is missing/);
    assert.ok(r.value.error.includes(image ?? 'scranton-pipeline-sandbox:fake-1'));
  }
  process.env.FAKE_PIPELINE_DOCKER_ABSENT = '1';
  const r = await f.req(f.route() + '/pipeline/runs', { task: 'Demo', demo: true, sandbox: { mode: 'docker' } });
  assert.equal(r.code, 409); assert.match(r.value.error, /Docker daemon/);
  assert.deepEqual((await f.req(f.route() + '/pipeline')).value.runs, []);
  const id = await f.start({ task: 'Demo', demo: true, sandbox: { mode: 'host', trustHost: false } });
  const gate = await f.wait(id, 'awaiting_approval');
  assert.equal(gate.status.sandbox.mode, 'host');
  await f.decide(id, gate.status, 'reject'); await f.wait(id, 'rejected');
});

test('Pipeline invalid models return 400 before any Docker preflight', async (t) => {
  const calls = path.resolve('.scratch/pipeline/n3/invalid-model-probes');
  fs.rmSync(calls, { force: true }); t.after(() => fs.rmSync(calls, { force: true }));
  const f = await setup(t, { env: { FAKE_PIPELINE_DOCKER_ABSENT: '1', FAKE_PIPELINE_PROBE_FILE: calls } });
  for (const models of [null, [], {}, { planner: { provider: 'openai', model: 'unknown' } }, { ...hostRun.models, reviewer: { provider: 'openai', model: '' } }]) {
    assert.equal((await f.req(f.route() + '/pipeline/runs', { task: 'Invalid models', models })).code, 400);
  }
  assert.equal(fs.existsSync(calls), false, 'invalid models must not invoke sandbox check');
});

for (const scenario of ['replan', 'parallel', 'evidence']) test(`real Pipeline ${scenario} demo over HTTP traverses every gate`, async (t) => {
  const python = path.resolve('.scratch/pipeline/venv/Scripts/python.exe');
  if (!fs.existsSync(python) || !fs.existsSync('engine/src/scranton_pipeline/__main__.py')) { t.skip('Development Python runtime or Pipeline engine entrypoint is not present yet'); return; }
  const f = await setup(t, { command: JSON.stringify([python, '-m', 'scranton_pipeline']) });
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { pipelineChildEnv } = await import('../../src/core/pipeline-command.js');
  let text;
  try { text = (await promisify(execFile)(python, ['-m', 'scranton_pipeline', 'demo', '--help'], { env: pipelineChildEnv(), timeout: 15000, windowsHide: true })).stdout; }
  catch (e) { t.skip('Engine demo help is not runnable yet: ' + e.message); return; }
  if (!text.includes('--scenario')) { t.skip('Engine demo --help does not list --scenario yet'); return; }
  if (scenario === 'evidence' && !/\{[^}]*\bevidence\b[^}]*\}/.test(text)) { t.skip('Engine demo --help does not list evidence in scenario choices yet'); return; }
  const id = await f.start({ task: 'Scenario demo', demo: true, demoScenario: scenario, sandbox: { mode: 'host', trustHost: true } });
  const gates = [], deadline = Date.now() + 60000; let last;
  while (Date.now() < deadline) {
    const r = await f.req(f.runRoute(id)); last = r;
    if (r.code === 404 || r.value.live) { await sleep(50); continue; }
    assert.equal(r.code, 200);
    const view = r.value, status = view.status;
    if (view.launchError || ['failed', 'suspended'].includes(status?.status)) assert.fail(`Engine ${scenario} scenario failed: ${JSON.stringify(view)}`);
    if (status?.status === 'awaiting_approval') {
      gates.push(status.pending.gate);
      if (scenario === 'evidence' && status.pending.gate === 'delivery') {
        assert.ok(status.pending.risk_flags.includes('criteria_not_demonstrated'));
        assert.ok(!status.pending.risk_flags.includes('grounding_violations'));
      }
      if (scenario === 'replan' && gates.length === 2) {
        assert.equal(status.pending.revision, 1); assert.equal(typeof status.pending.replan_reason, 'string'); assert.ok(status.pending.risk_flags.includes('replan'));
      }
      assert.equal((await f.decide(id, status)).code, 202); continue;
    }
    if (status?.status === 'succeeded') {
      assert.deepEqual(gates, scenario === 'replan' ? ['plan', 'plan', 'delivery'] : ['plan', 'delivery']);
      assert.deepEqual(status.sandbox, { mode: 'host', isolated: false, image: null, isolation: 'No OS isolation.', setup_network: false });
      if (scenario === 'parallel') assert.equal(view.events.find((e) => e.type === 'wave_started')?.data.wave, 1);
      else if (scenario === 'replan') assert.ok(view.events.some((e) => e.type === 'replanned'));
      else {
        assert.deepEqual(status.grounding.violations, { unseen_target: 1, false_absence: 1 });
        assert.deepEqual(status.grounding.criteria.map((c) => c.state), ['demonstrated', 'met_not_demonstrated']);
      }
      const grounding = view.events.filter((e) => e.type === 'grounding');
      t.diagnostic(`Real ${scenario} grounding scopes: ${JSON.stringify(grounding.map((e) => [e.data.role, e.data.scope]))}`);
      assert.ok(grounding.length > 0, 'finished run must contain grounding events');
      const scopes = { planner: /^plan:r\d+$/, reviewer: /^review:\d+$/, implementer: /^(step:[^\s]+|int:\d+)$/ };
      for (const { data } of grounding) {
        assert.ok(Object.hasOwn(scopes, data.role), `Unknown grounding role: ${data.role}`);
        assert.match(data.scope, /^(plan:r\d+|review:\d+|step:[^\s]+|int:\d+)$/);
        assert.match(data.scope, scopes[data.role], `${data.role} scope: ${data.scope}`);
      }
      for (const role of Object.keys(scopes)) assert.ok(grounding.some((e) => e.data.role === role), `Missing ${role} grounding`);
      if (scenario === 'replan') assert.deepEqual([...new Set(grounding.filter((e) => e.data.role === 'planner').map((e) => e.data.scope))], ['plan:r0', 'plan:r1']);
      return;
    }
    await sleep(50);
  }
  assert.fail(`Engine ${scenario} scenario did not finish: ${JSON.stringify(last)}`);
});

const pipelineDir = (f) => path.join(f.dataDir, 'projects', f.project.id, 'chats', f.chats[0].id, 'pipeline');
const fakeGrounding = (scenario, mode = 'enforce', decided = true, outputs = scenario === 'parallel' ? 4 : scenario === 'replan' ? 5 : 3) => {
  const refuted = scenario === 'replan', violationRate = refuted ? 1 / outputs : 0;
  const answer = decided ? 1 : 0, trajectory = decided && refuted ? 0.5 : 1, unadjusted = (answer + trajectory) / 2;
  const round = (v) => Math.round(v * 10000) / 10000;
  return { mode, answer, trajectory, unadjusted, violation_rate: round(violationRate), adjusted: round(unadjusted * (1 - violationRate) ** 2), tier: refuted ? violationRate <= 0.1 ? 'minor' : violationRate <= 0.25 ? 'major' : 'failing' : 'clean', outputs, violations: refuted ? { false_absence: 1 } : {}, criteria: decided ? [{ id: 'c1', verified_by: 'checks', state: refuted ? 'met_not_demonstrated' : 'demonstrated', by: refuted ? 'none' : 'baseline', checks: ['test'] }] : [], probe: { status: 'not_needed' } };
};

test('Pipeline grounding and guidance reject wrong types and values with exact 400 bodies', async (t) => {
  const f = await setup(t);
  for (const demo of [false, true]) for (const [field, values, message] of [
    ['grounding', ['', 'off', 'ENFORCE', null, true, 1, {}, []], 'grounding: Expected enforce or observe'],
    ['guidance', ['', 'true', 'false', null, 0, 1, {}, []], 'guidance: Expected boolean']
  ]) for (const value of values) {
    assert.deepEqual(await f.req(f.route() + '/pipeline/runs', { ...hostRun, demo, [field]: value }), { code: 400, value: { error: message } });
  }
  assert.deepEqual((await f.req(f.route() + '/pipeline')).value.runs, []);
});

test('Pipeline grounding and guidance reach normal config and demo flags without absent defaults', async (t) => {
  const f = await setup(t);
  for (const demo of [false, true]) for (const settings of [{}, { grounding: 'enforce', guidance: false }, { grounding: 'observe', guidance: true }, { grounding: 'observe' }, { guidance: false }]) {
    const id = await f.start({ ...hostRun, demo, ...settings }), first = await f.wait(id, 'awaiting_approval');
    const runDir = path.join(pipelineDir(f), 'runs', id), cfg = JSON.parse(fs.readFileSync(path.join(runDir, 'config.json')));
    for (const candidate of demo ? [cfg] : [cfg, JSON.parse(fs.readFileSync(path.join(pipelineDir(f), 'requests', id + '.json')))]) {
      if (settings.grounding === undefined) assert.equal(Object.hasOwn(candidate, 'grounding'), false);
      else assert.deepEqual(candidate.grounding, { mode: settings.grounding });
      if (settings.guidance === undefined) assert.equal(Object.hasOwn(candidate, 'procedure'), false);
      else assert.deepEqual(candidate.procedure, { enabled: settings.guidance });
    }
    if (demo) {
      const argv = JSON.parse(fs.readFileSync(path.join(runDir, 'argv.json')));
      assert.equal(argv.includes('--grounding'), settings.grounding !== undefined);
      assert.equal(argv.includes('--guidance'), settings.guidance !== undefined);
      if (settings.grounding !== undefined) assert.equal(argv[argv.indexOf('--grounding') + 1], settings.grounding);
      if (settings.guidance !== undefined) assert.equal(argv[argv.indexOf('--guidance') + 1], String(settings.guidance));
    }
    await f.decide(id, first.status, 'reject'); await f.wait(id, 'rejected');
  }
});

test('Pipeline fake exposes zero-count grounding and disabled procedure before its first model call', async (t) => {
  const f = await setup(t, { slow: 800 }), id = await f.start();
  let view;
  for (let i = 0; i < 100; i++) { const r = await f.req(f.runRoute(id)); if (r.code === 200) { view = r.value; break; } await sleep(10); }
  assert.equal(view.status.status, 'running');
  assert.deepEqual(view.status.grounding, fakeGrounding('basic', 'enforce', false, 0));
  assert.deepEqual(view.status.procedure, { enabled: false, name: null, digest: null, situation: null });
  const first = await f.wait(id, 'awaiting_approval');
  await f.decide(id, first.status, 'reject'); await f.wait(id, 'rejected');
});

for (const scenario of ['basic', 'parallel', 'replan']) for (const mode of ['enforce', 'observe']) test(`Pipeline fake ${scenario} ${mode} grounding and procedure wire survives every HTTP gate`, async (t) => {
  const f = await setup(t), id = await f.start({ task: 'Grounded demo', demo: true, demoScenario: scenario, grounding: mode, guidance: true });
  const first = await f.wait(id, 'awaiting_approval');
  assert.deepEqual(first.status.grounding, fakeGrounding('basic', mode, false, 1));
  const procedure = { enabled: true, name: 'fake-guidance', digest: (await import('node:crypto')).createHash('sha256').update('fake-guidance').digest('hex'), situation: 'plan.start' };
  assert.deepEqual(first.status.procedure, procedure);
  assert.equal((await f.decide(id, first.status)).code, 202);
  if (scenario === 'replan') {
    const revised = await f.wait(id, 'awaiting_approval');
    assert.equal(revised.status.pending.gate, 'plan');
    assert.deepEqual(revised.status.grounding, { ...fakeGrounding('replan', mode, false, 3), trajectory: 0.5, unadjusted: 0.25, adjusted: 0.1111 });
    assert.deepEqual(revised.status.procedure, { ...procedure, situation: 'plan.replan' });
    const refutation = revised.events.find((e) => e.type === 'grounding' && e.data.violations.includes('false_absence'));
    assert.deepEqual(refutation.data, { role: 'implementer', scope: 'step:s1', accepted: mode === 'observe', violations: ['false_absence'], cited: 0, shown: 1 });
    assert.ok(refutation.seq < revised.events.find((e) => e.type === 'replanned').seq);
    assert.equal((await f.decide(id, revised.status)).code, 202);
  }
  const delivery = await f.wait(id, 'awaiting_approval'), expected = fakeGrounding(scenario, mode);
  assert.equal(delivery.status.pending.gate, 'delivery');
  assert.deepEqual(delivery.status.grounding, expected);
  assert.deepEqual(delivery.status.pending.grounding, expected);
  assert.deepEqual(delivery.status.pending.risk_flags, scenario === 'replan' ? ['criteria_not_demonstrated', ...(mode === 'observe' ? ['grounding_violations'] : [])] : []);
  assert.deepEqual(delivery.status.procedure, { ...procedure, situation: 'review.start' });
  const events = delivery.events, calls = events.filter((e) => e.type === 'llm_call'), grounding = events.filter((e) => e.type === 'grounding');
  assert.equal(calls.length, expected.outputs); assert.equal(grounding.length, calls.length);
  const expectedScopes = scenario === 'replan'
    ? [['planner', 'plan:r0'], ['implementer', 'step:s1'], ['planner', 'plan:r1'], ['implementer', 'step:r1-s1'], ['reviewer', 'review:0']]
    : scenario === 'parallel'
      ? [['planner', 'plan:r0'], ['implementer', 'step:s1'], ['implementer', 'step:s2'], ['reviewer', 'review:0']]
      : [['planner', 'plan:r0'], ['implementer', 'step:s1'], ['reviewer', 'review:0']];
  for (const type of ['grounding', 'procedure']) assert.deepEqual(events.filter((e) => e.type === type).map((e) => [e.data.role, e.data.scope]), expectedScopes, `${scenario} ${type} scopes`);
  assert.equal(events.filter((e) => e.type === 'procedure').length, calls.length);
  assert.deepEqual(events.filter((e) => e.type === 'procedure').map((e) => e.data), calls.map((e, i) => ({ role: e.data.role, scope: grounding[i].data.scope, situation: e.data.role === 'planner' ? i === 0 ? 'plan.start' : 'plan.replan' : e.data.role === 'implementer' ? 'implement.start' : 'review.start', matched: true })));
  assert.deepEqual(events.find((e) => e.type === 'criteria_decided').data, { states: { [expected.criteria[0].state]: 1 } });
  assert.deepEqual(events.find((e) => e.type === 'probe_finished').data, { status: 'not_needed', checks: [] });
  for (const type of ['criteria_decided', 'probe_finished']) assert.equal(events.find((e) => e.type === type).node, 'ground');
  assert.ok(events.find((e) => e.node === 'review').seq < events.find((e) => e.node === 'ground').seq);
  assert.ok(events.find((e) => e.node === 'ground').seq < events.find((e) => e.node === 'package').seq);
  if (scenario !== 'replan') assert.deepEqual(events.find((e) => e.type === 'absence_verified').data, { kind: 'missing_symbol', subject: 'genuinely_absent', files_searched: 1 });
  const runDir = path.join(pipelineDir(f), 'runs', id);
  assert.deepEqual(delivery.status, JSON.parse(fs.readFileSync(path.join(runDir, 'status.json'))));
  assert.deepEqual(events, fs.readFileSync(path.join(runDir, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse));
  assert.deepEqual(grounding.map((e) => e.data), calls.map((e, i) => ({ role: e.data.role, scope: expectedScopes[i][1], accepted: mode === 'observe' || !(scenario === 'replan' && i === 1), violations: scenario === 'replan' && i === 1 ? ['false_absence'] : [], cited: e.data.role === 'reviewer' ? 1 : 0, shown: 1, ...(scenario === 'parallel' && e.data.role === 'implementer' ? { lane: `s${i}` } : {}) })));
  assert.deepEqual(delivery.status.pending, { gate: 'delivery', digest: delivery.status.pending.digest, path: path.join(runDir, 'delivery/candidate.diff'), files: [{ path: 'demo.txt', action: 'modify', added: 1, removed: 1 }], grounding: expected, risk_flags: scenario === 'replan' ? ['criteria_not_demonstrated', ...(mode === 'observe' ? ['grounding_violations'] : [])] : [] });
  assert.match(delivery.status.pending.digest, /^[a-f0-9]{64}$/);
  const statusFile = path.join(runDir, 'status.json'), saved = fs.readFileSync(statusFile);
  try {
    const groundStatus = { ...delivery.status, node: 'ground', phase: 'review' };
    fs.writeFileSync(statusFile, JSON.stringify(groundStatus));
    assert.deepEqual((await f.req(f.runRoute(id))).value.status, groundStatus);
  } finally { fs.writeFileSync(statusFile, saved); }
  assert.equal((await f.decide(id, delivery.status)).code, 202);
  const done = await f.wait(id, 'succeeded');
  assert.deepEqual(done.status.grounding, expected); assert.deepEqual(done.status.procedure, { ...procedure, situation: 'review.start' });
});

test('Pipeline evidence rejects observe before launching and accepts explicit enforce', async (t) => {
  const f = await setup(t);
  assert.deepEqual(await f.req(f.route() + '/pipeline/runs', { task: 'Evidence', demo: true, demoScenario: 'evidence', grounding: 'observe' }), { code: 400, value: { error: 'grounding: The evidence demo needs enforce' } });
  assert.deepEqual((await f.req(f.route() + '/pipeline')).value.runs, []);
  const id = await f.start({ task: 'Evidence', demo: true, demoScenario: 'evidence', grounding: 'enforce' });
  const first = await f.wait(id, 'awaiting_approval');
  const argv = JSON.parse(fs.readFileSync(path.join(pipelineDir(f), 'runs', id, 'argv.json')));
  assert.equal(argv[0], 'demo');
  assert.equal(argv[argv.indexOf('--scenario') + 1], 'evidence');
  assert.equal(argv[argv.indexOf('--grounding') + 1], 'enforce');
  await f.decide(id, first.status, 'reject'); await f.wait(id, 'rejected');
});

test('Pipeline fake evidence enforce grounding repairs survive both HTTP gates', async (t) => {
  const f = await setup(t), id = await f.start({ task: 'Evidence', demo: true, demoScenario: 'evidence', guidance: true });
  const first = await f.wait(id, 'awaiting_approval');
  assert.equal(first.status.pending.gate, 'plan');
  assert.deepEqual(first.plan.acceptance_criteria.map((c) => [c.id, c.checks]), [['c1', ['test']], ['c2', ['stable']]]);
  const planner = first.events.filter((e) => e.type === 'grounding');
  assert.deepEqual(planner.map((e) => e.data), [
    { role: 'planner', scope: 'plan:r0', accepted: false, violations: ['unseen_target'], cited: 0, shown: 1 },
    { role: 'planner', scope: 'plan:r0', accepted: true, violations: [], cited: 0, shown: 1 }
  ]);
  assert.ok(planner[1].seq < first.events.find((e) => e.type === 'gate_waiting').seq);
  assert.equal((await f.decide(id, first.status)).code, 202);
  const delivery = await f.wait(id, 'awaiting_approval');
  assert.equal(delivery.status.pending.gate, 'delivery');
  const expected = {
    mode: 'enforce', answer: 1, trajectory: 0.5417, unadjusted: 0.7708,
    violation_rate: 0.4, adjusted: 0.2775, tier: 'failing', outputs: 5,
    violations: { unseen_target: 1, false_absence: 1 },
    criteria: [
      { id: 'c1', verified_by: 'checks', state: 'demonstrated', by: 'baseline', checks: ['test'] },
      { id: 'c2', verified_by: 'checks', state: 'met_not_demonstrated', by: 'none', checks: ['stable'] }
    ], probe: { status: 'not_needed' }
  };
  assert.deepEqual(delivery.status.grounding, expected);
  assert.deepEqual(delivery.status.pending.grounding, expected);
  assert.deepEqual(delivery.status.pending.risk_flags, ['criteria_not_demonstrated']);
  const events = delivery.events, grounding = events.filter((e) => e.type === 'grounding');
  assert.equal(events.filter((e) => e.type === 'llm_call').length, 5);
  assert.deepEqual(grounding.map((e) => e.data), [...planner.map((e) => e.data),
    { role: 'implementer', scope: 'step:s1', accepted: false, violations: ['false_absence'], cited: 0, shown: 1 },
    { role: 'implementer', scope: 'step:s1', accepted: true, violations: [], cited: 0, shown: 1 },
    { role: 'reviewer', scope: 'review:0', accepted: true, violations: [], cited: 1, shown: 1 }
  ]);
  assert.deepEqual(events.filter((e) => e.type === 'procedure').map((e) => [e.data.role, e.data.scope, e.data.situation]), [
    ['planner', 'plan:r0', 'plan.start'], ['planner', 'plan:r0', 'plan.repair'],
    ['implementer', 'step:s1', 'implement.start'], ['implementer', 'step:s1', 'implement.repair'], ['reviewer', 'review:0', 'review.start']
  ]);
  for (const [type, data] of [['criteria_decided', { states: { demonstrated: 1, met_not_demonstrated: 1 } }], ['probe_finished', { status: 'not_needed', checks: [] }]]) {
    const event = events.find((e) => e.type === type);
    assert.equal(event.node, 'ground'); assert.deepEqual(event.data, data);
    assert.ok(grounding.at(-1).seq < event.seq);
    assert.ok(event.seq < events.find((e) => e.node === 'package').seq);
  }
  assert.equal((await f.decide(id, delivery.status)).code, 202);
  const done = await f.wait(id, 'succeeded');
  assert.deepEqual(done.status.grounding, expected);
  assert.deepEqual(done.events.filter((e) => e.type === 'gate_waiting').map((e) => e.data.gate), ['plan', 'delivery']);
});

test('Pipeline conversation field validates strict booleans before creating a request', async (t) => {
  const f = await setup(t);
  for (const conversation of [null, 0, 1, 'true', 'false', [], {}]) {
    const r = await f.req(f.route() + '/pipeline/runs', { task: 'Question', demo: true, conversation });
    assert.equal(r.code, 400);
    assert.equal(r.value.error, 'conversation: Expected boolean');
  }
  assert.deepEqual((await f.req(f.route() + '/pipeline')).value.runs, []);
});

test('Pipeline conversation config is opt-in, byte-compatible off, and list replies use task redaction', async (t) => {
  const f = await setup(t);
  const expected = { schema: 1, agentsMd: true, models: Object.fromEntries(['planner', 'implementer', 'reviewer'].map((role) => [role, { provider: 'openai_compatible', model: 'gpt-4o', base_url: 'https://api.openai.com/v1', api_key_env: `SCRANTON_PIPELINE_KEY_${role.toUpperCase()}` }])), pricing: { 'gpt-4o': { input_per_mtok: 2.5, output_per_mtok: 10, cached_input_per_mtok: 1.25 } }, limits: { max_replans: 1 }, execution: { max_parallel_steps: 1 }, sandbox: { mode: 'host' }, checks: [], setup: [], allow_no_checks: true, approvals: { plan: 'always' }, review: { enabled: true }, skills: { enabled: true, library: path.resolve(f.dataDir, 'projects', f.project.id, 'skills') } };
  for (const fields of [{}, { conversation: false }, { conversation: true }]) {
    const id = await f.start({ ...hostRun, ...fields }), gate = await f.wait(id, 'awaiting_approval');
    const base = path.join(f.dataDir, 'projects', f.project.id, 'chats', f.chats[0].id, 'pipeline');
    const bytes = fs.readFileSync(path.join(base, 'requests', id + '.json'), 'utf8');
    const cfg = fields.conversation ? { schema: 1, agentsMd: true, conversation: true, ...Object.fromEntries(Object.entries(expected).filter(([name]) => !['schema', 'agentsMd'].includes(name))) } : expected;
    assert.equal(bytes, JSON.stringify(cfg, null, 2) + '\n');
    await f.decide(id, gate.status, 'reject'); await f.wait(id, 'rejected');
    const file = path.join(base, 'runs', id, 'status.json'), status = JSON.parse(fs.readFileSync(file));
    status.task = key;
    status.reply = { from: 'pipeline', kind: 'result', text: key + 'x'.repeat(4100), truncated: false, citations: ['E-1234567890'] };
    fs.writeFileSync(file, JSON.stringify(status));
    const row = (await f.req(f.route() + '/pipeline')).value.runs.find((r) => r.runId === id);
    assert.equal(row.task, '[REDACTED]');
    assert.equal(row.reply.text, ('[REDACTED]' + 'x'.repeat(4100)).slice(0, 4000));
    assert.equal(row.reply.truncated, true);
    assert.deepEqual(row.reply.citations, ['E-1234567890']);
  }
});

test('Pipeline conversation demos pass the switch only when enabled and accept answer scenario', async (t) => {
  const f = await setup(t);
  for (const fields of [{}, { conversation: false }, { conversation: true }, { conversation: true, demoScenario: 'answer' }]) {
    const id = await f.start({ task: 'Demo question', demo: true, ...fields });
    const gate = await f.wait(id, 'awaiting_approval');
    const runRoot = path.join(f.dataDir, 'projects', f.project.id, 'chats', f.chats[0].id, 'pipeline/runs');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(runRoot, id, 'argv.json'))), [
      'demo', '--run-root', runRoot, '--run-id', id, '--workspace-root', path.join(f.dir, 'workspaces'), '--delivery', 'apply',
      '--scenario', fields.demoScenario ?? 'basic', '--sandbox', 'scranton', '--windows-mode', 'low', ...(fields.conversation ? ['--conversation'] : []), '--parent-guard'
    ]);
    await f.decide(id, gate.status, 'reject'); await f.wait(id, 'rejected');
  }
  for (const demo of [undefined, false]) {
    const r = await f.req(f.route() + '/pipeline/runs', { task: 'x', demo, demoScenario: 'answer', conversation: true });
    assert.equal(r.code, 400); assert.match(r.value.error, /^demoScenario:/);
  }
});

for (const setting of ['0', '1']) test(`AGENTS.md effective setting ${setting} reaches fake Pipeline config`, async t => {
  const f = await setup(t, { env: { SCRANTON_AGENTS_MD: setting } });
  const id = await f.start(hostRun), gate = await f.wait(id, 'awaiting_approval');
  const config = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'projects', f.project.id, 'chats', f.chats[0].id, 'pipeline/runs', id, 'config.json')));
  assert.equal(config.agentsMd, setting === '1');
  await f.decide(id, gate.status, 'reject'); await f.wait(id, 'rejected');
});

test('AGENTS.md file opt-out and flags > env > file reach the fake Pipeline', async t => {
  const { createPipelineSupervisor } = await import('../../src/core/pipeline-supervisor.js');
  const f = await setup(t);
  fs.writeFileSync(path.join(f.dir, 'scranton.config.json'), JSON.stringify({ agentsMd: false }));
  const auth = { listAccounts: () => [{ id: 'openai', kind: 'api_key', status: 'signed_in' }], resolveAuth: async () => ({ key }) };
  for (const [override, flags, expected] of [[undefined, {}, false], ['1', {}, true], ['1', { agentsMd: false }, false]]) {
    const env = { ...process.env }; delete env.SCRANTON_AGENTS_MD;
    if (override !== undefined) env.SCRANTON_AGENTS_MD = override;
    const supervisor = createPipelineSupervisor({ dataDir: f.dataDir, cwd: f.dir, flags, env, auth });
    try {
      const { runId } = await supervisor.start(f.project, f.chats[0], hostRun);
      const file = path.join(f.dataDir, 'projects', f.project.id, 'chats', f.chats[0].id, 'pipeline/runs', runId, 'config.json');
      const deadline = Date.now() + 10000;
      while (!fs.existsSync(file) && Date.now() < deadline) await sleep(20);
      assert.equal(JSON.parse(fs.readFileSync(file)).agentsMd, expected);
    } finally { await supervisor.close(); }
    // Each subsequent start needs a terminal previous run, not a paused gate.
    for (const run of supervisor.list(f.chats[0]).runs) {
      if (!['succeeded', 'failed', 'rejected', 'cancelled'].includes(run.status)) {
        const other = createPipelineSupervisor({ dataDir: f.dataDir, env, auth });
        try { await other.action(f.chats[0], run.runId, 'cancel', {}); } finally { await other.close(); }
      }
    }
  }
});

test('Pipeline sandbox body rejects invalid modes, fields and strict network recipes before probing', async (t) => {
  const f = await setup(t, { env: { FAKE_PIPELINE_PROBE_FILE: '' } }), calls = path.join(f.dir, 'calls.jsonl');
  process.env.FAKE_PIPELINE_PROBE_FILE = calls;
  const start = (body) => f.req(f.route() + '/pipeline/runs', { task: 'Test sandbox selection', models, ...body });
  for (const sandbox of [null, [], {}, { mode: 'future' }, { mode: 'scranton', extra: true },
    { mode: 'host', image: 'repo:tag', trustHost: true }, { mode: 'scranton', image: 'repo:tag' }, { mode: 'docker', image: 'not an image' },
    { mode: 'scranton', trustHost: true }, { mode: 'docker', trustHost: false }, { mode: 'host', trustHost: 'true' },
    { mode: 'host', windowsMode: 'low', trustHost: true }, { mode: 'docker', windowsMode: 'strict' }, { mode: 'scranton', windowsMode: 'other' }]) {
    assert.equal((await start({ sandbox })).code, 400, JSON.stringify(sandbox));
  }
  for (const trustHost of [undefined, false]) {
    const r = await start({ sandbox: { mode: 'host', trustHost } });
    assert.equal(r.code, 409); assert.match(r.value.error, /trustHost:true/);
  }
  for (const demo of [false, true]) {
    const r = await start({ demo, sandbox: { mode: 'scranton', windowsMode: 'strict' }, setup: [
      { id: 'offline', command: 'node -v', network: false }, { id: 'deps', command: 'npm ci', network: true },
    ] });
    assert.equal(r.code, 400); assert.match(r.value.error, /^setup\[1\]\.network:/);
  }
  assert.equal(fs.existsSync(calls), false);
  assert.deepEqual((await f.req(f.route() + '/pipeline')).value.runs, []);
});

test('Pipeline omitted sandbox launches Low, explicit strict stays strict, and neither grants host trust', async (t) => {
  const f = await setup(t, { env: { FAKE_PIPELINE_DOCKER_ABSENT: '1' } });
  const base = path.join(f.dataDir, 'projects', f.project.id, 'chats', f.chats[0].id, 'pipeline');
  for (const mode of ['low', 'strict']) {
    const id = await f.start({ task: 'Native fixture', models, ...(mode === 'strict' ? { sandbox: { mode: 'scranton', windowsMode: 'strict' } } : {}),
      setup: [{ id: 'setup', command: 'node -v', network: mode === 'low' }] });
    const gate = await f.wait(id, 'awaiting_approval');
    const request = path.join(base, 'requests', id + '.json'), argv = path.join(base, 'runs', id, 'argv.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(request)).sandbox, { mode: 'scranton', windows_mode: mode });
    assert.equal(JSON.parse(fs.readFileSync(request + '.launch.json')).trustHost, false);
    assert.equal(JSON.parse(fs.readFileSync(argv)).includes('--trust-host'), false);
    assert.equal(gate.status.sandbox.windows_mode, mode);
    assert.equal(gate.status.sandbox.setup_network, mode === 'low');
    assert.equal((await f.decide(id, gate.status, 'reject')).code, 202); await f.wait(id, 'rejected');
  }
});

test('Pipeline native GET caches for three seconds, while start re-probes just its chosen mode and fails closed', async (t) => {
  const calls = path.resolve('.scratch/pipeline/chat-node/tests/native-probe-calls.jsonl');
  fs.rmSync(calls, { force: true }); t.after(() => fs.rmSync(calls, { force: true }));
  const f = await setup(t, { env: { FAKE_PIPELINE_PROBE_FILE: calls, FAKE_PIPELINE_NATIVE_STRICT_ABSENT: '0',
    FAKE_PIPELINE_NATIVE_LOW_ABSENT: '0', FAKE_PIPELINE_NATIVE_REASON: 'Helper not ready: password=redact-me' } });
  const probes = () => fs.readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse).filter(args => args.includes('scranton'));
  const get = async () => (await f.req('/api/pipeline')).value.sandbox.native;
  const [native, again] = await Promise.all([get(), get()]);
  assert.deepEqual(again, native);
  assert.deepEqual(native, { platform: 'win32', available: true, reason: null, modes: {
    low: { available: true, reason: null, backend: 'low-integrity', checkNetwork: 'allow', setupNetworkAllowed: true },
    strict: { available: true, reason: null, backend: 'appcontainer', checkNetwork: 'none', setupNetworkAllowed: false },
  } });
  const all = ['check', '--mode', 'scranton'];
  assert.deepEqual(probes(), [all]);
  process.env.FAKE_PIPELINE_NATIVE_STRICT_ABSENT = '1';
  assert.deepEqual(await get(), native);
  const r = await f.req(f.route() + '/pipeline/runs', { task: 'No strict fallback', models, sandbox: { mode: 'scranton', windowsMode: 'strict' } });
  assert.equal(r.code, 409); assert.match(r.value.error, /strict.*Helper not ready: password=\[REDACTED\]/);
  assert.deepEqual(probes(), [all, [...all, '--windows-mode', 'strict']]);
  await sleep(3100);
  const expired = await get();
  assert.equal(expired.available, true);
  assert.deepEqual(expired.modes.strict, { available: false, reason: 'Helper not ready: password=[REDACTED]', backend: null, checkNetwork: null, setupNetworkAllowed: false });
  assert.deepEqual(probes(), [all, [...all, '--windows-mode', 'strict'], all]);
  process.env.FAKE_PIPELINE_NATIVE_LOW_ABSENT = '1';
  const omitted = await f.req(f.route() + '/pipeline/runs', { task: 'No implicit host', models });
  assert.equal(omitted.code, 409); assert.match(omitted.value.error, /low.*Helper not ready/);
  assert.deepEqual((await f.req(f.route() + '/pipeline')).value.runs, []);
});

test('Pipeline default demo falls back to host only when Low is unavailable and stores no implicit trust', async (t) => {
  const f = await setup(t, { env: { FAKE_PIPELINE_NATIVE_LOW_ABSENT: '1' } });
  const explicit = await f.req(f.route() + '/pipeline/runs', { task: 'Demo', demo: true, sandbox: { mode: 'scranton' } });
  assert.equal(explicit.code, 409);
  const id = await f.start({ task: 'Default demo', demo: true });
  const gate = await f.wait(id, 'awaiting_approval');
  const base = path.join(f.dataDir, 'projects', f.project.id, 'chats', f.chats[0].id, 'pipeline');
  assert.equal(gate.status.sandbox.mode, 'host');
  assert.equal(JSON.parse(fs.readFileSync(path.join(base, 'requests', id + '.json.launch.json'))).trustHost, false);
  assert.equal((await f.decide(id, gate.status, 'reject')).code, 202); await f.wait(id, 'rejected');
});

test('Pipeline native capability and start do not wait for a stalled Docker probe', { timeout: 10000 }, async (t) => {
  const f = await setup(t, { env: { FAKE_PIPELINE_PROBE_SLOW_MS: '60000', FAKE_PIPELINE_DOCKER_ABSENT: '1' } });
  const first = (await f.req('/api/pipeline')).value.sandbox;
  assert.equal(first.native.available, true);
  assert.deepEqual(first.docker, { available: false, version: null, reason: 'Checking Docker availability', pending: true });
  const id = await f.start({ task: 'Native while Docker is pending', models });
  const gate = await f.wait(id, 'awaiting_approval');
  assert.equal(gate.status.sandbox.mode, 'scranton');
});

test('Pipeline host and Docker continuation keeps persisted trust and config without a native probe', async (t) => {
  const calls = path.resolve('.scratch/pipeline/chat-node/tests/continuation-calls.jsonl');
  fs.rmSync(calls, { force: true }); t.after(() => fs.rmSync(calls, { force: true }));
  const f = await setup(t, { env: { FAKE_PIPELINE_INVOCATIONS: calls, FAKE_PIPELINE_NATIVE_INVALID: '1' } });
  for (const sandbox of [{ mode: 'host', trustHost: true }, { mode: 'docker' }]) {
    const id = await f.start({ task: 'Persisted legacy sandbox', models, sandbox });
    const gate = await f.wait(id, 'awaiting_approval');
    const config = path.join(f.dataDir, 'projects', f.project.id, 'chats', f.chats[0].id, 'pipeline/runs', id, 'config.json');
    const before = fs.readFileSync(config, 'utf8');
    assert.equal((await f.decide(id, gate.status, 'reject')).code, 202);
    const done = await f.wait(id, 'rejected');
    assert.equal(done.status.sandbox.mode, sandbox.mode);
    assert.equal(fs.readFileSync(config, 'utf8'), before);
    const invocations = fs.readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(invocations.some(args => args[0] === 'sandbox' && args.includes('scranton')), false);
    assert.equal(invocations.filter(args => args[0] === 'resume').at(-1).includes('--trust-host'), sandbox.mode === 'host');
  }
  const native = (await f.req('/api/pipeline')).value.sandbox.native;
  assert.equal(native.available, false); assert.match(native.reason, /invalid data/);
});

test('catalogue prices reach the engine for known models; unknown or conflicting ones stay unpriced', async () => {
  const { pipelinePricing } = await import('../../src/core/pipeline-supervisor.js');
  const catalog = [{ provider: 'openai', id: 'a', cost: { input: 1, output: 4 } }, { provider: 'other', id: 'a', cost: { input: 2, output: 4 } }, { provider: 'openai', id: 'b', cost: {} }];
  assert.deepEqual(pipelinePricing({ planner: { provider: 'openai', model: 'a' }, reviewer: { provider: 'openai', model: 'a' } }, catalog), { a: { input_per_mtok: 1, output_per_mtok: 4 } });
  assert.deepEqual(pipelinePricing({ planner: { provider: 'openai', model: 'a' }, reviewer: { provider: 'other', model: 'a' } }, catalog), {});
  assert.deepEqual(pipelinePricing({ planner: { provider: 'openai', model: 'b' }, reviewer: { provider: 'custom', model: 'c' } }, catalog), {});
  assert.deepEqual(pipelinePricing({ planner: { provider: 'openai', model: 'd' } }, [{ provider: 'openai', id: 'd', cost: { input: 2, output: 8, cacheRead: 0.2 } }]), { d: { input_per_mtok: 2, output_per_mtok: 8, cached_input_per_mtok: 0.2 } });
});

test('bridge models leave room for reasoning unless thinking is off', async () => {
  const { bridgeModel } = await import('../../src/core/pipeline-supervisor.js');
  const medium = bridgeModel({ provider: 'openai', model: 'm', thinking: 'medium' });
  assert.deepEqual(medium.command.slice(-6), ['--provider', 'openai', '--model', 'm', '--thinking', 'medium']);
  assert.equal(medium.max_output_tokens, 32768); assert.equal(medium.timeout_s, 600);
  assert.equal(bridgeModel({ provider: 'openai', model: 'm' }).max_output_tokens, 32768, 'the model default may reason');
  const off = bridgeModel({ provider: 'openai', model: 'm', thinking: 'off' });
  assert.equal(off.max_output_tokens, undefined); assert.equal(off.timeout_s, undefined);
});

test('a thinking level reaches the bridge command; invalid or direct-API levels are refused', async (t) => {
  const f = await setup(t);
  const models = (thinking) => Object.fromEntries(['planner', 'implementer', 'reviewer'].map((role) => [role, { provider: 'openai', model: 'gpt-4o', thinking }]));
  const bad = await f.req(f.route() + '/pipeline/runs', { ...hostRun, models: models('loud') });
  assert.equal(bad.code, 400);
  assert.match(bad.value.error, /models\.planner\.thinking: Expected one of off, minimal/);
  const direct = await f.req(f.route() + '/pipeline/runs', { ...hostRun, models: models('medium') });
  assert.equal(direct.code, 400, 'the API-key fixture uses the direct transport');
  assert.match(direct.value.error, /Only signed-in accounts \(the bridge\) support a thinking level/);
});

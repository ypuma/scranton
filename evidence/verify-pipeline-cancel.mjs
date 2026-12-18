// Two independent supervisors and a scripted engine process held at a deterministic gate.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = resolve(process.argv[2] || '.');
const observer = process.argv[3] === '--observe';
const iterations = Number(process.env.SAMPLES || 3);
const polls = Number(process.env.POLLS || 20);
for (const n of [iterations, polls]) assert.ok(Number.isInteger(n) && n > 0 && n <= 100);
const base = resolve('.scratch/pipeline/cancel-pair');
fs.mkdirSync(base, { recursive: true });
const dir = observer ? process.argv[4] : fs.mkdtempSync(join(base, 'pair-'));
const dataDir = join(dir, 'data'), log = join(dir, 'invocations');
Object.assign(process.env, {
  SCRANTON_CREDENTIALS_DIR: join(dir, 'keys'), PI_CODING_AGENT_DIR: join(dir, 'pi'),
  SCRANTON_FAKE_MODE: '1', SCRANTON_FAKE_SCENARIO: 'happy',
  SCRANTON_PIPELINE_WORKSPACE_ROOT: join(dir, 'workspaces'),
  SCRANTON_PIPELINE_COMMAND: JSON.stringify([process.execPath, resolve('tools/fake-pipeline.js')]),
  FAKE_PIPELINE_INVOCATIONS: log,
});
const core = name => import(pathToFileURL(join(root, 'src/core', name + '.js')));
const { createProjectRegistry } = await core('projects');
const { createPipelineSupervisor } = await core('pipeline-supervisor');
const registry = createProjectRegistry({ dataDir });
const engine = createPipelineSupervisor({ dataDir, registry, auth: { listAccounts: () => [] } });
const launches = () => fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse).filter(([cmd]) => cmd === 'cancel').length;
async function until(test) {
  const end = performance.now() + 12000;
  while (!test()) {
    if (performance.now() > end) throw Error('Gate timeout');
    await delay(5);
  }
}
async function request(chat, id) {
  const before = launches();
  const stamp = performance.now();
  await engine.action(chat, id, 'cancel', {});
  const ms = performance.now() - stamp;
  const marker = join(dataDir, 'projects', chat.projectId, 'chats', chat.id, 'pipeline/runs', id, 'cancel.requested');
  const recorded = fs.existsSync(marker);
  await until(() => fs.existsSync(marker) && !engine.owns(chat));
  const pending = launches() - before;
  let live = 0;
  for (let i = 0; i < polls; ++i) if ((await engine.inspect(chat, id)).live) live++;
  return { recorded, ms, pending, extra: launches() - before - pending, live };
}

async function pair(project, sample, type) {
  const barrier = join(dir, 'hold-' + sample);
  const chat = registry.createChat(project.id, { engine: 'pipeline' });
  const owner = join(chat.hiveDir, 'control', 'owner.json');
  process.env.FAKE_PIPELINE_GATE_BARRIER = barrier;
  const { runId } = await engine.start(project, chat, { task: 'Offline cancellation', demo: true });
  await until(() => fs.existsSync(barrier + '.ready'));
  const lease = fs.readFileSync(owner, 'utf8');
  const before = launches();
  const peer = fork(new URL(import.meta.url), [root, '--observe', dir, chat.projectId, chat.id, runId], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(peer, 'exit');
  let result, start;
  try {
    [result] = await Promise.race([once(peer, 'message'), exited.then(() => { throw Error('Observer exited'); })]);
    assert.equal((await exited)[0], 0);
    assert.equal(fs.readFileSync(owner, 'utf8'), lease);
    assert.equal((await engine.inspect(chat, runId)).status.status, 'awaiting_approval');
  } finally {
    start = performance.now();
    fs.writeFileSync(barrier + '.release', '');
    if (peer.exitCode == null) peer.kill();
    await exited;
  }
  await until(() => !engine.owns(chat));
  const ms = performance.now() - start;
  assert.equal(fs.existsSync(owner), false);
  const view = await engine.inspect(chat, runId);
  assert.equal(view.status.status, 'cancelled');
  assert.equal(view.events.filter(e => e.type === 'run_finished').length, 1);
  assert.equal(view.launchError, null);
  assert.equal(view.cancelError, null);
  return { type, ...result, finish: ms, total: launches() - before };
}

async function slowHandoff(project) {
  const chat = registry.createChat(project.id, { engine: 'pipeline' });
  delete process.env.FAKE_PIPELINE_GATE_BARRIER;
  const { runId } = await engine.start(project, chat, { task: 'Offline slow handoff', demo: true });
  await until(() => !engine.owns(chat));
  const before = launches();
  const lock = join(dataDir, 'projects', project.id, 'chats', chat.id, 'pipeline/runs', runId, 'lock');
  fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
  const start = performance.now();
  try {
    await engine.action(chat, runId, 'cancel', {});
    await delay(12000);
  } finally { fs.rmSync(lock, { force: true }); }
  await until(() => !engine.owns(chat));
  const view = await engine.inspect(chat, runId);
  const attempts = launches() - before;
  assert.equal(view.cancelError, null);
  assert.equal(view.status.status, 'cancelled');
  assert.equal(view.events.filter(e => e.type === 'run_finished').length, 1);
  assert.ok(attempts > 1 && attempts < 12);
  return { attempts, elapsedMs: performance.now() - start };
}

if (observer) {
  const chat = registry.getChat(process.argv[5], process.argv[6]);
  try { process.send(await request(chat, process.argv[7])); }
  finally { await engine.close(); }
} else {
  try {
    const project = registry.addProject({ name: 'Owner', create: true, workspace: join(dir, 'project') });
    const samples = [];
    for (let i = 0; i < iterations; ++i) samples.push(await pair(project, i, 'plan'));
    const slow = process.argv.includes('--slow-handoff') ? await slowHandoff(project) : undefined;
    const sum = name => samples.reduce((n, sample) => n + Number(sample[name]), 0);
    const median = name => samples.map(sample => sample[name]).sort((a, b) => a - b)[Math.floor(samples.length / 2)];
    console.log(JSON.stringify({ node: process.version, os: process.platform, iterations, polls, slow, summary: {
      live: sum('live'), recorded: sum('recorded'), pending: sum('pending'), extra: sum('extra'), total: sum('total'),
      requestMedianMs: median('ms'), finishMedianMs: median('finish'),
    }, samples }, null, 2));
    if (!process.argv.includes('--baseline')) {
      assert.equal(sum('recorded'), iterations);
      assert.equal(sum('live'), iterations * polls);
      assert.equal(sum('pending'), 0);
      assert.equal(sum('extra'), 0);
      assert.equal(sum('total'), iterations);
    }
  } finally {
    await engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Prove a blocked registry mutation cannot starve the desktop's real child
// watchdog. Uses an isolated run, a scripted human gate and a second process.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { fakeAllocation } from '../tools/fake-pipeline-allocation.js';

const base = resolve('.scratch/registry-activity');
fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(join(base, 'live-')), dataDir = join(dir, 'data');
Object.assign(process.env, {
  SCRANTON_CREDENTIALS_DIR: join(dir, 'credentials'), PI_CODING_AGENT_DIR: join(dir, 'pi'),
  SCRANTON_FAKE_MODE: '1', SCRANTON_FAKE_SCENARIO: 'blocked', SCRANTON_DATA: dataDir,
  SCRANTON_PIPELINE_WORKSPACE_ROOT: join(dataDir, 'pipeline-workspaces'),
  SCRANTON_ISOLATION_ROOT: join(dir, 'isolation'),
});
const size = (label, fallback = 0) => Number(process.argv.find(arg => arg.startsWith('--' + label + '='))?.split('=')[1] ?? fallback);
const files = size('remove-files'), chats = size('remove-chats'), runs = size('runs', 10);
const external = process.argv.includes('--workspaces');
const custom = process.argv.includes('--custom-root');
const every = size('pipeline-every', 5);
if (custom) process.env.SCRANTON_PIPELINE_WORKSPACE_ROOT = join(dir, 'custom-workspaces');
assert.ok(Number.isInteger(every) && every > 0 && Math.floor(chats / every) * runs <= 20000);
assert.ok(Number.isInteger(chats) && chats >= 0 && chats <= 10000 && Number.isInteger(runs) && runs >= 0 && runs <= 10000);
assert.ok(Number.isInteger(files) && files >= 0 && files <= 200000);
const source = resolve(process.argv[2] || '.', 'src');
const { createProjectRegistry } = await import(pathToFileURL(join(source, 'core/projects.js')));
const { startVisualizerServer } = await import(pathToFileURL(join(source, 'server/visualizer-server.js')));
const registry = createProjectRegistry({ dataDir });
const project = registry.addProject({ name: 'Initial', create: true, workspace: join(dir, 'workspace') });
const chat = registry.createChat(project.id);
const route = '/api/projects/' + project.id + '/chats/' + chat.id;
let server, owner, heartbeat, sent = 0, last = 0, gap = 0;
const control = { auth: { close() {} }, runner(exe, args, opts) {
  const child = spawn(exe, args, opts);
  const write = child.stdin.write.bind(child.stdin);
  child.stdin.write = (value, ...rest) => {
    if (value === 'heartbeat\n') {
      const now = performance.now();
      if (last) gap = Math.max(gap, now - last);
      last = now;
      sent++;
    }
    return write(value, ...rest);
  };
  return child;
} };
const get = async (url, body) => {
  const res = await fetch(server.url + url, {
    headers: { 'X-Scranton-Client': '1', 'Content-Type': 'application/json' },
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), signal: AbortSignal.timeout(files ? 90000 : 15000),
  });
  return { status: res.status, data: await res.json() };
};
async function live() {
  const deadline = performance.now() + 20000;
  while (performance.now() < deadline) {
    const { data } = await get(route + '/control');
    if (data.pendingHuman) return data.pendingHuman;
    assert.ok(!data.lastExit, data.lastExit?.outputTail || 'Unexpected exit');
    await delay(50);
  }
  throw Error('Fixture did not reach a human decision');
}

const nativeOwner = process.argv.includes('--native-owner');
async function hold(ms) {
  owner = spawn(process.execPath, ['--input-type=module', '-e', (nativeOwner ? [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "const { createRegistryLock } = await import(process.argv[3]);",
    "const dir = fs.realpathSync.native(path.dirname(process.argv[1]));",
    "createRegistryLock(dir)(() => {",
    "  process.stdout.write('locked\\n');",
    "  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,Number(process.argv[2]));",
    "});",
  ] : [
    "import fs from 'node:fs';",
    "const lock = process.argv[1];",
    "fs.writeFileSync(lock, JSON.stringify({pid: process.pid}), {flag:'wx'});",
    "console.log('locked');",
    "setTimeout(() => fs.unlinkSync(lock), Number(process.argv[2]));",
  ]).join('\n'), join(dataDir, '.registry-lock'), String(ms), pathToFileURL(join(source, 'core/registry-lock.js')).href], { stdio: ['ignore', 'pipe', 'inherit'] });
  const done = once(owner, 'exit');
  await Promise.race([once(owner.stdout, 'data'), done.then(() => { throw Error('Could not hold the fixture lock'); })]);
  return { done };
}

function seedRemoval() {
  const victim = registry.addProject({ name: 'Remove', create: true, workspace: join(dir, 'separate') });
  const archived = registry.createChat(victim.id);
  fs.writeFileSync(join(victim.workspace, 'keep'), 'unchanged');
  for (let i = 0; i < files; i++) {
    const folder = join(archived.hiveDir, 'runs', String(Math.floor(i / 250)));
    if (i % 250 === 0) fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(join(folder, 'small-' + i), 'x');
  }
  for (let i = 0; i < chats; i++) {
    const id = 'chat-' + i, engine = (i + 1) % every === 0 ? 'pipeline' : undefined;
    const chat = join(dataDir, 'projects', victim.id, 'chats', id);
    fs.mkdirSync(chat);
    fs.writeFileSync(join(chat, 'chat.json'), JSON.stringify({ ...archived, id, engine, hiveDir: join(chat, 'hive') }));
    if (engine) for (let n = 0; n < runs; n++) {
      const run = join(chat, 'pipeline', 'runs', 'run' + String(n).padStart(6, '0'));
      fs.mkdirSync(run, { recursive: true });
      fs.writeFileSync(join(run, 'status.json'), JSON.stringify({ status: 'succeeded' }));
      if (external) {
        const runId = String(1000000000 + i * 10000 + n);
        const workspaceRoot = process.env.SCRANTON_PIPELINE_WORKSPACE_ROOT;
        const workspace = join(workspaceRoot, runId);
        fs.writeFileSync(join(run, 'run.json'), JSON.stringify({ workspace }));
        fs.renameSync(run, join(chat, 'pipeline', 'runs', runId));
        fs.mkdirSync(workspace, { recursive: true });
        fs.writeFileSync(join(workspace, 'result'), 'private');
        fakeAllocation(join(chat, 'pipeline', 'runs', runId), workspace, 'main', { proof: !process.argv.includes('--no-proof') });
        const requests = join(chat, 'pipeline', 'requests');
        fs.mkdirSync(requests, { recursive: true });
        fs.writeFileSync(join(requests, runId + '.json.launch.json'), JSON.stringify({ workspaceRoot }));
      }
    }
  }
  return victim;
}

async function removal(victim, pending) {
  while (performance.now() - last < 650) await delay(10);
  let largestGap = 0, previous = performance.now(), locked = 0, held = 0;
  const marker = join(fs.realpathSync.native(dataDir), '.registry-lock');
  const open = fs.openSync, unlink = fs.unlinkSync;
  fs.openSync = (file, ...args) => {
    const fd = open(file, ...args);
    if ((file === marker || String(file).startsWith(marker + '.')) && !locked) locked = performance.now();
    return fd;
  };
  fs.unlinkSync = file => {
    if (file === marker && locked) {
      held = Math.max(held, performance.now() - locked);
      locked = 0;
    }
    return unlink(file);
  };
  heartbeat = setInterval(() => {
    const now = performance.now();
    largestGap = Math.max(largestGap, now - previous);
    previous = now;
  }, 10);
  try {
    const start = performance.now(), before = sent;
    const job = get('/api/projects/remove', { id: victim.id, deleteHistory: true }).then(result => ({ ...result, elapsed: performance.now() - start }));
    await delay(25);
    const occupied = await get('/api/app/busy');
    const serviced = Math.round(performance.now() - start);
    const rename = await get('/api/projects/rename', { id: project.id, name: 'Changed' });
    const mutationMs = Math.round(performance.now() - start);
    const result = await job;
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.deepEqual(result.data, { ok: true });
    assert.deepEqual(fs.readdirSync(join(dataDir, '.removals')), []);
    if (external) assert.deepEqual(fs.readdirSync(process.env.SCRANTON_PIPELINE_WORKSPACE_ROOT), []);
    assert.equal(rename.status, 200);
    assert.equal(fs.readFileSync(join(victim.workspace, 'keep'), 'utf8'), 'unchanged');
    assert.equal(fs.existsSync(join(dataDir, 'projects', victim.id)), false);
    await delay(1100);
    const after = (await get(route + '/control')).data;
    const same = after.pendingHuman?.runId === pending.runId && after.pendingHuman?.requestSeq === pending.requestSeq;
    return { files, chats, runs, every, external, custom, elapsed: Math.round(result.elapsed), lockMs: Math.round(held * 100) / 100, serviced, mutationMs,
      running: occupied.data.running, waiting: occupied.data.waitingForHuman, heartbeats: sent - before,
      maxHeartbeatGap: Math.round(gap), maxTimerGap: Math.round(largestGap), same };
  } finally { fs.openSync = open; fs.unlinkSync = unlink; clearInterval(heartbeat); }
}

try {
  const victim = files ? seedRemoval() : null;
  server = await startVisualizerServer({ dataDir, publicDir: dir, port: 0, control });
  const started = await get(route + '/runs', { demo: { scenario: 'blocked', delayMs: 0 } });
  assert.equal(started.status, 202, JSON.stringify(started.data));
  const pending = await live();
  const report = victim ? [await removal(victim, pending)] : [];
  for (const [ms, name, expected] of victim ? [] : [[450, 'Changed', 200], [5700, 'Must not change', 409]]) {
    // Start the competing operation late in a heartbeat period.
    while (performance.now() - last < 650) await delay(10);
    const { done } = await hold(ms);
    let largestGap = 0, previous = performance.now();
    heartbeat = setInterval(() => {
      const now = performance.now();
      largestGap = Math.max(largestGap, now - previous);
      previous = now;
    }, 10);
    const start = performance.now(), before = sent;
    const rename = get('/api/projects/rename', { id: project.id, name });
    await delay(100);
    const occupied = await get('/api/app/busy');
    const serviced = Math.round(performance.now() - start);
    const { status } = await rename;
    const elapsed = Math.round(performance.now() - start);
    const [exit] = await done;
    assert.equal(exit, 0);
    clearInterval(heartbeat);
    const after = (await get(route + '/control')).data;
    const same = after.pendingHuman?.runId === pending.runId && after.pendingHuman?.requestSeq === pending.requestSeq;
    report.push({ holdMs: ms, status, elapsed, serviced, running: occupied.data.running, waiting: occupied.data.waitingForHuman,
      heartbeatsDuringLock: sent - before, maxHeartbeatGap: Math.round(gap), maxTimerGap: Math.round(largestGap), same });
    assert.equal(status, expected);
    assert.equal(registry.getProject(project.id).name, 'Changed');
  }
  console.log(JSON.stringify({ node: process.version, os: process.platform, nativeOwner, report }, null, 2));
  for (const row of report) {
    assert.ok(row.same && row.running === 1 && row.waiting === 1, 'The same decision must remain live');
    assert.ok(row.serviced < 400 && row.maxTimerGap < 250, 'Read-only operations must not wait on the writer');
    if (row.files) assert.ok(row.mutationMs < 500 && row.lockMs > 0 && row.lockMs < 200, 'Removal must release the registry before bulk cleanup');
    assert.ok(row.maxHeartbeatGap < 2000, 'A waiting update must not interrupt the parent heartbeat');
  }
} finally {
  clearInterval(heartbeat);
  if (owner?.exitCode === null) owner.kill();
  if (server) {
    await get(route + '/runs/stop', {}).catch(() => {});
    await server.close();
  }
  fs.rmSync(dir, { force: true, recursive: true });
}

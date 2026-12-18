// Compare advisory summaries with the final admission check on one chat.
// A real scripted subprocess waits at a plan gate. A startup sample stops
// inside onStarting after reservation, before launching another worker.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const root = resolve(process.argv[2] ?? '.');
const samples = Number(process.argv[3] ?? 9);
assert.ok(Number.isInteger(samples) && samples > 0 && samples <= 100);
const parent = resolve('.scratch/pipeline/bench-history');
fs.mkdirSync(parent, { recursive: true });
const folder = fs.mkdtempSync(join(parent, 'run-'));
for (const name of ['SCRANTON_CREDENTIALS_DIR', 'PI_CODING_AGENT_DIR', 'HOME', 'TMPDIR']) {
  fs.mkdirSync(process.env[name] = join(folder, name), { mode: 0o700 });
}
Object.assign(process.env, { TMP: process.env.TMPDIR, TEMP: process.env.TMPDIR,
  USERPROFILE: process.env.HOME, SCRANTON_FAKE_MODE: '1', SCRANTON_FAKE_SCENARIO: 'happy' });
const core = name => import(pathToFileURL(join(root, 'src/core', name + '.js')));
const { createBriefCache } = await core('brief-cache');
const { createProjectRegistry } = await core('projects');
const { createPipelineSupervisor } = await core('pipeline-supervisor');
const read = fs.readFileSync;
let files, bytes, locked;
fs.readFileSync = function (file, ...args) {
  const data = read.call(this, file, ...args);
  if (/[\\/]status\.json$/.test(String(file))) {
    files++;
    bytes += Buffer.byteLength(data);
  }
  return data;
};

function finish(iterator) {
  for (;;) {
    const next = iterator.next();
    if (next.done) return next.value;
  }
}

async function sample(operation, work) {
  const values = [];
  for (let i = 0; i <= samples; i++) {
    files = bytes = locked = 0;
    const start = performance.now();
    await work();
    values.push({ files, bytes, lockMs: locked, elapsedMs: performance.now() - start });
  }
  const first = values.shift();
  const percentile = p => Object.fromEntries(Object.keys(first).map(key => {
    const sorted = values.map(value => value[key]).sort((a, b) => a - b);
    return [key, +sorted[Math.ceil(p * sorted.length) - 1].toFixed(3)];
  }));
  return { operation, first, median: percentile(.5), p95: percentile(.95), values };
}

async function measure(n) {
  const dataDir = join(folder, 'data-' + n);
  const registry = createProjectRegistry({ dataDir });
  const project = registry.addProject({ name: 'History', workspace: join(folder, 'project-' + n), create: true });
  const chat = registry.createChat(project.id, { engine: 'pipeline' });
  const runs = join(dataDir, 'projects', project.id, 'chats', chat.id, 'pipeline/runs');
  for (let i = 0; i < n; i++) {
    const run_id = 'arc' + String(i).padStart(6, '0');
    const created_at = new Date(1700000000000 + i * 100000).toISOString();
    const status = { schema: 1, run_id, status: 'succeeded', phase: 'done', created_at, updated_at: created_at,
      task: 'Read the project', reply: { text: 'status '.repeat(60) }, checks: [{ id: 'full', output_tail: 'PASS '.repeat(2400) }] };
    fs.mkdirSync(join(runs, run_id), { recursive: true });
    fs.writeFileSync(join(runs, run_id, 'status.json'), JSON.stringify(status));
  }
  const barrier = join(folder, 'hold-' + n);
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP,
    SCRANTON_CREDENTIALS_DIR: process.env.SCRANTON_CREDENTIALS_DIR, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    SCRANTON_PIPELINE_COMMAND: JSON.stringify([process.execPath, resolve('tools/fake-pipeline.js')]),
    SCRANTON_PIPELINE_WORKSPACE_ROOT: join(folder, 'workspaces'), FAKE_PIPELINE_GATE_BARRIER: barrier, FAKE_PIPELINE_SLOW_MS: '0',
  };
  const host = { ...registry, locked: fn => registry.locked(() => {
    const start = performance.now();
    try { return fn(); } finally { locked += performance.now() - start; }
  }) };
  let admit = false;
  const service = createPipelineSupervisor({ env, registry: host, dataDir, auth: { listAccounts: () => [] },
    onStarting() { if (!admit) throw Error('Stop before launch'); } });
  const begin = service.beginBriefs ?? createBriefCache(16384, 6 * 1024 * 1024);
  const start = () => service.start(project, chat, { demo: true, task: 'Probe startup' });
  function list(active) {
    const cache = begin();
    const history = finish(service.listSteps(chat, cache));
    finish(cache.complete());
    assert.equal(history.runs.length, n + Number(active));
    assert.equal(Boolean(service.snapshot(chat, history).run), active);
    if (active) assert.equal(history.runs.at(-1).status, 'awaiting_approval');
  }
  try {
    const idle = await sample('idle', () => list(false));
    const enter = await sample('enter', () => assert.rejects(start(), /Stop before launch/));
    assert.ok(enter.values.every(row => row.files >= n && row.lockMs > 0));
    admit = true;
    const { runId } = await start();
    const deadline = performance.now() + 10000;
    while (!fs.existsSync(barrier + '.ready')) {
      if (performance.now() > deadline) throw Error('Gate timeout');
      await wait(5);
    }
    const active = await sample('active', () => list(true));
    assert.equal((await service.inspect(chat, runId)).live, true);
    return { n, idle, enter, active };
  } finally {
    fs.writeFileSync(barrier + '.release', '');
    await service.close();
  }
}

try {
  const rows = [];
  for (const n of [10, 100, 500, 2000]) rows.push(await measure(n));
  console.log(JSON.stringify({ node: process.version, os: process.platform, samples, rows, maxRssKiB: process.resourceUsage().maxRSS }));
} finally {
  fs.readFileSync = read;
  fs.rmSync(folder, { recursive: true, force: true });
}

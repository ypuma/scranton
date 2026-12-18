// Synthetic desktop registry, local HTTP, no model requests. Run from the
// checkout. Pass another tree as the first argument for a baseline.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const base = resolve('.scratch/registry-benchmark');
fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(join(base, 'run-'));
const dataDir = join(dir, 'data');
Object.assign(process.env, {
  SCRANTON_ISOLATION_ROOT: join(dir, 'isolation'),
  SCRANTON_CREDENTIALS_DIR: join(dir, 'credentials'), PI_CODING_AGENT_DIR: join(dir, 'pi'),
  SCRANTON_FAKE_MODE: '1', SCRANTON_FAKE_SCENARIO: 'happy', SCRANTON_DATA: dataDir,
});
const source = resolve(process.argv[2] || '.', 'src');
const from = name => import(pathToFileURL(join(source, name)));
const { createProjectRegistry } = await from('core/projects.js');
const { startVisualizerServer } = await from('server/visualizer-server.js');
const number = (name, fallback) => {
  const value = Number(process.env[name] || fallback);
  assert.ok(Number.isSafeInteger(value) && value >= 0, name);
  return value;
};
const chats = number('CHATS', 1000), projects = number('PROJECTS', 10), archives = number('ARCHIVES', 1);
const leases = number('LEASES', 1), removed = number('REMOVED', 0), samples = number('SAMPLES', 7);
const pipelineEvery = number('PIPELINE_EVERY', 5);
const activity = Boolean(number('ACTIVITY', 0)), large = number('LARGE_MIB', 0);
const occupied = leases + Number(activity);
assert.ok(large <= 20);
assert.ok(samples && projects && chats > leases && chats >= projects);
const created = i => new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
const name = i => 'chat-' + String(i).padStart(6, '0');
const project = i => 'project-' + (i % projects);
const save = (file, value) => {
  fs.mkdirSync(resolve(file, '..'), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value) + '\n');
};

function seed() {
  const list = Array.from({ length: projects }, (_, i) => {
    const workspace = join(dir, 'workspace', project(i));
    fs.mkdirSync(workspace, { recursive: true });
    return { id: project(i), workspace, name: 'Project ' + i, createdAt: created(i) };
  });
  save(join(dataDir, 'projects.json'), { v: 1, projects: list });
  for (let i = 0; i < chats + removed; i++) {
    const chat = join(dataDir, 'projects', project(i), 'chats', name(i));
    const hiveDir = join(chat, 'hive');
    if (i >= chats) { fs.mkdirSync(chat, { recursive: true }); continue; }
    const pipeline = i >= leases && i !== chats - 1 && pipelineEvery && (i + 1) % pipelineEvery === 0;
    save(join(chat, 'chat.json'), { id: name(i), projectId: project(i), title: 'Thread ' + i, hiveDir,
      createdAt: created(i), updatedAt: created(i), ...(pipeline && { engine: 'pipeline' }) });
    if (i < leases) save(join(hiveDir, 'control', 'owner.json'), { v: 1, runId: 'live-' + i, token: 'fixture-' + i });
    for (let j = 0; j < archives; j++) {
      const runId = 'run' + String(j).padStart(7, '0'), ts = created(i * archives + j);
      if (pipeline) {
        save(join(chat, 'pipeline', 'runs', runId, 'status.json'), { schema: 1, run_id: runId, created_at: ts,
          status: 'succeeded', phase: 'done', updated_at: ts, task: 'Synthetic task', reply: { kind: 'answer', text: 'Ready' } });
        continue;
      }
      const root = j === archives - 1 ? hiveDir : join(hiveDir, 'runs', runId);
      save(join(root, 'state.json'), { v: 1, runId, status: 'finished', updatedAt: ts, lastSeq: 2 });
      const lines = [{ v: 1, seq: 1, type: 'run_started', ts, runId, request: 'Synthetic task' },
        { v: 1, seq: 2, type: 'run_finished', ts, runId, status: 'success', summary: 'Ready' }];
      const file = join(root, 'events.jsonl');
      if (!i && !j && large) {
        const chunk = JSON.stringify({ type: 'log', runId, message: 'x'.repeat(220) }) + '\n';
        const prefix = JSON.stringify(lines[0]) + '\n', suffix = JSON.stringify(lines[1]) + '\n';
        const repeat = Math.floor((large * 1024 * 1024 - prefix.length - suffix.length) / chunk.length);
        fs.writeFileSync(file, prefix + chunk.repeat(repeat) + suffix);
      } else fs.writeFileSync(file, lines.map(line => JSON.stringify(line) + '\n').join(''));
    }
  }
}

const round = value => Math.round(value * 1000) / 1000;
const times = data => {
  const sorted = data.slice().sort((a, b) => a - b);
  return { median: round(sorted[Math.floor(sorted.length / 2)]), p95: round(sorted[Math.ceil(sorted.length * 0.95) - 1]), p99: round(sorted[Math.ceil(sorted.length * 0.99) - 1]) };
};
let count, clock = 0;
const now = Date.now;
Date.now = () => now() + clock;
const descriptors = new Map();
for (const method of ['readFileSync', 'fstatSync', 'statSync', 'lstatSync', 'realpathSync', 'readdirSync', 'openSync', 'closeSync', 'readSync', 'existsSync']) {
  const command = fs[method];
  fs[method] = Object.assign(function (file, ...args) {
    if (count) {
      count[method] = (count[method] ?? 0) + 1;
      const source = typeof file === 'number' ? descriptors.get(file) : file;
      if (method === 'readFileSync' && typeof source === 'string') {
        const key = basename(source);
        count[key] = (count[key] ?? 0) + 1;
      }
    }
    const result = command.call(this, file, ...args);
    if (method === 'openSync' && count) descriptors.set(result, file);
    if (method === 'closeSync') descriptors.delete(file);
    return result;
  }, command);
}
const realpath = fs.realpathSync.native;
fs.realpathSync.native = (...args) => {
  if (count) count.native = (count.native ?? 0) + 1;
  return realpath(...args);
};
const settings = { chats, projects, archives, leases, removed, pipelineEvery, samples, large, activity };
const report = { node: process.version, os: process.platform, settings };
let server, live, stream, heartbeat = 0, lastBeat = 0, maxHeartbeatGap = 0;
const headers = { 'X-Scranton-Client': '1', 'Content-Type': 'application/json' };
function runner(exe, args, options) {
  if (!activity || live) throw Error('This benchmark cannot launch another run');
  const child = spawn(exe, args, options);
  const write = child.stdin.write.bind(child.stdin);
  child.stdin.write = (value, ...rest) => {
    if (value === 'heartbeat\n') {
      const now = performance.now();
      if (lastBeat) maxHeartbeatGap = Math.max(maxHeartbeatGap, now - lastBeat);
      lastBeat = now;
      heartbeat++;
    }
    return write(value, ...rest);
  };
  return child;
}
async function startLive(registry) {
  const chat = registry.createChat(project(0), { title: 'Active demo' });
  const url = server.url + '/api/projects/' + project(0) + '/chats/' + chat.id;
  const start = await fetch(url + '/runs', { headers, method: 'POST', body: JSON.stringify({ demo: { scenario: 'blocked', delayMs: 0 } }) });
  assert.equal(start.status, 202, await start.text());
  const signal = AbortSignal.timeout(180000);
  const events = await fetch(url + '/events', { headers, signal });
  stream = events.body.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';
  while (!text.includes('"hitl_request"')) {
    const { done, value } = await stream.read();
    assert.equal(done, false);
    text += value;
  }
  const status = async () => (await (await fetch(url + '/control', { headers, signal })).json()).pendingHuman;
  const pending = await status();
  assert.ok(pending?.runId && pending.requestSeq);
  return { chat, pending, status, url };
}
try {
  seed();
  const registry = createProjectRegistry({ dataDir });
  const began = performance.now();
  server = await startVisualizerServer({ dataDir, publicDir: dir, port: 0, maxConcurrentRuns: Math.max(1, occupied),
    control: { auth: { close() {} }, runner } });
  report.startupMs = round(performance.now() - began);
  if (activity) live = await startLive(registry);
  const target = chats - 1;
  const url = '/api/projects/' + project(target) + '/chats/' + name(target);
  async function get(path, post = false) {
    const response = await fetch(server.url + path, { method: post ? 'POST' : 'GET',
      headers,
      ...(post && { body: JSON.stringify({ request: 'Capacity test' }) }) });
    const data = await response.json();
    assert.equal(response.status, post ? 429 : 200, path + ' ' + JSON.stringify(data.error));
    return data;
  }
  async function probe(label, run, projectResult = value => value) {
    let cold, expected, last;
    const durations = [], stalls = [];
    for (let i = 0; i <= samples; i++) {
      if (label === 'discovery' || label === 'spaced') clock += 1100;
      let gap = 0, prev = performance.now();
      const tick = () => {
        const at = performance.now();
        gap = Math.max(gap, at - prev);
        prev = at;
      };
      const timer = setInterval(tick, 1);
      const counters = {};
      let elapsed, value;
      try {
        count = counters;
        const start = performance.now();
        value = await run();
        elapsed = performance.now() - start;
        count = null;
        tick();
      } finally { count = null; clearInterval(timer); }
      const checksum = createHash('sha256').update(JSON.stringify(projectResult(value))).digest('hex');
      if (!i) { expected = checksum; cold = { ms: round(elapsed), maxGapMs: round(gap), fs: counters }; }
      else {
        assert.equal(checksum, expected, label + ' has inconsistent replies');
        durations.push(elapsed);
        stalls.push(gap);
        last = counters;
      }
      await delay(2);
    }
    report[label] = { first: cold, ms: times(durations), maxGapMs: times(stalls), fs: last, checksum: expected };
    console.error(label, report[label].ms.median, 'ms, max gap p99', report[label].maxGapMs.p99);
  }
  await probe('chat', () => registry.getChat(project(target), name(target)), c => [c.id, c.title]);
  await probe('scoped', () => get(url + '/control'), s => [s.enabled, s.run, s.pendingHuman, s.recoveryRequired]);
  await probe('spaced', () => get(url + '/control'), s => [s.enabled, s.run, s.pendingHuman, s.recoveryRequired]);
  await probe('control', () => get('/api/control'), s => {
    assert.equal(s.running, occupied);
    assert.equal(s.pendingHuman, Number(activity));
    return [s.running, s.pendingHuman, s.chats.filter(c => c.chatId !== live?.chat.id).map(c => [c.chatId, c.recoveryRequired])];
  });
  await probe('busy', () => get('/api/app/busy'), s => {
    assert.equal(s.running, occupied);
    return s;
  });
  await probe('discovery', () => get('/api/projects'), s => {
    assert.equal(s.running, occupied);
    const rows = s.projects.flatMap(p => p.chats);
    if (activity) assert.equal(rows.find(c => c.id === live.chat.id)?.status, 'needs_human');
    const list = rows.filter(c => c.id !== live?.chat.id);
    assert.equal(list.length, chats);
    for (const [id, chat] of list.entries()) {
      assert.equal(chat.runs, archives, id);
      assert.equal(chat.status, Number(chat.id.slice(5)) < leases ? 'running' : archives ? 'done' : 'idle');
    }
    return [s.running, s.tasks, list];
  });
  if (occupied) await probe('admission', () => get(url + '/runs', true), s => s.error);
  if (activity) {
    const after = await live.status();
    assert.equal(after?.runId, live.pending.runId);
    assert.equal(after?.requestSeq, live.pending.requestSeq);
    report.activity = { heartbeat, maxHeartbeatGap: round(maxHeartbeatGap), sameQuestion: true, streamOpened: true };
    console.error('activity', JSON.stringify(report.activity));
  }
  report.peakMiB = round(process.resourceUsage().maxRSS / 1024);
  console.log(JSON.stringify(report, null, 2));
} finally {
  Date.now = now;
  if (stream) await stream.cancel().catch(() => {});
  if (live) await fetch(live.url + '/runs/stop', { headers, method: 'POST', body: '{}' }).catch(() => {});
  if (server) await server.close();
  fs.rmSync(dir, { force: true, recursive: true });
}

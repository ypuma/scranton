import '../core/isolation-test-root.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createProjectRegistry } from '../../src/core/projects.js';
import { createPipelineSupervisor } from '../../src/core/pipeline-supervisor.js';
import { createBriefCache } from '../../src/core/brief-cache.js';
import { pipelineRows } from '../../src/core/pipeline-listing.js';
import { metadata, readPipelineRecord } from '../../src/core/pipeline-metadata.js';
import { readRunLease } from '../../src/core/run-lease.js';

const demo = { task: 'Offline lifecycle', demo: true };

async function until(read) {
  const end = performance.now() + 10000;
  while (performance.now() < end) {
    const value = await read();
    if (value) return value;
    await wait(10);
  }
  assert.fail('Timed out waiting for ' + read);
}

function fixture(t, options = {}) {
  const base = resolve('.scratch/pipeline/lifecycle');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(join(base, 'case-'));
  const dataDir = join(dir, 'data'), workspace = join(dir, 'project');
  fs.mkdirSync(workspace);
  const registry = createProjectRegistry({ dataDir });
  const project = registry.addProject({ name: 'Offline', workspace });
  const newChat = () => registry.createChat(project.id, { engine: 'pipeline' });
  const chat = newChat();
  const env = {
    ...process.env, SCRANTON_PIPELINE_COMMAND: JSON.stringify([process.execPath, resolve('tools/fake-pipeline.js')]),
    SCRANTON_PIPELINE_WORKSPACE_ROOT: join(dir, 'workspaces'), FAKE_PIPELINE_INVOCATIONS: join(dir, 'invocations'),
    FAKE_PIPELINE_SLOW_MS: '0',
  };
  const make = () => createPipelineSupervisor({ dataDir, registry, env, auth: { listAccounts: () => [] }, ...options });
  const service = make(), peer = make();
  t.after(async () => {
    await service.close();
    await peer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const lease = () => readRunLease(chat.hiveDir);
  const runs = target => join(dataDir, 'projects', project.id, 'chats', target.id, 'pipeline/runs');
  return { dir, dataDir, chat, project, newChat, env, service, peer, lease, registry, runs };
}

test('shutdown waits for a reserved start to release its lease and never launches it', async t => {
  const ready = Promise.withResolvers(), proceed = Promise.withResolvers();
  const f = fixture(t, { onStarting() { ready.resolve(); return proceed.promise; } });
  const start = f.service.start(f.project, f.chat, demo);
  await Promise.race([ready.promise, start]);
  const reservation = f.lease();
  const closing = f.service.close().then(() => f.lease()?.runId ?? null);
  await wait(20);
  proceed.resolve();
  await assert.rejects(start, /closing/);
  assert.ok(reservation?.runId);
  assert.equal(await closing, null, 'the owner must release its lease before close resolves');
  assert.equal(f.service.liveCount, 0);
  assert.equal(f.service.list(f.chat).runs.length, 0);
});

test('a peer sees the active owner at a published gate and the idle gate after exit', async t => {
  const f = fixture(t);
  const barrier = f.env.FAKE_PIPELINE_GATE_BARRIER = join(f.dir, 'plan');
  const { runId } = await f.service.start(f.project, f.chat, demo);
  try {
    await until(() => fs.existsSync(barrier + '.ready'));
    assert.equal((await f.peer.inspect(f.chat, runId)).live, true);
    assert.deepEqual(f.peer.snapshot(f.chat).run, { runId });
  } finally { fs.writeFileSync(barrier + '.release', ''); }
  await until(() => !f.lease());
  assert.equal(f.peer.snapshot(f.chat).run, null);
  assert.deepEqual(f.peer.snapshot(f.chat).pendingHuman, { runId });
});

test('a retry keeps its previous launch diagnostic on disk but hides it until the new attempt settles', async t => {
  const f = fixture(t);
  const { runId } = await f.service.start(f.project, f.chat, demo);
  await until(() => !f.lease());
  const decision = (await f.service.inspect(f.chat, runId)).status.pending;
  const approve = () => f.service.action(f.chat, runId, 'decision', { gate: 'plan', decision: 'approve', digest: decision.digest });
  f.env.FAKE_PIPELINE_LAUNCH_ERROR = 'resume';
  await approve();
  await until(() => !f.lease());
  const error = (await f.service.inspect(f.chat, runId)).launchError;
  assert.ok(error?.message);
  const file = join(f.dataDir, 'projects', f.project.id, 'chats', f.chat.id, 'pipeline/requests', runId + '.error.json');
  delete f.env.FAKE_PIPELINE_LAUNCH_ERROR;
  const barrier = f.env.FAKE_PIPELINE_GATE_BARRIER = join(f.dir, 'delivery');
  f.env.FAKE_PIPELINE_GATE_BARRIER_NAME = 'delivery';
  await approve();
  try {
    await until(() => fs.existsSync(barrier + '.ready'));
    assert.ok(fs.existsSync(file));
    for (const service of [f.service, f.peer]) {
      const current = await service.inspect(f.chat, runId);
      assert.equal(current.live, true);
      assert.equal(current.launchError, null);
    }
  } finally { fs.writeFileSync(barrier + '.release', ''); }
  await until(() => !f.lease());
  assert.equal(fs.existsSync(file), false);
  assert.equal((await f.service.inspect(f.chat, runId)).launchError, null);
});

test('a Docker check started before a build cannot reject the next run or overwrite the new image result', async t => {
  const f = fixture(t);
  const build = f.env.FAKE_PIPELINE_BUILD_BARRIER = join(f.dir, 'build');
  f.env.FAKE_PIPELINE_IMAGE_FILE = join(f.dir, 'image');
  f.env.FAKE_PIPELINE_IMAGE_MISSING = '1';
  const launch = chat => f.service.start(f.project, chat, { ...demo, sandbox: { mode: 'docker' } });
  await f.service.buildSandbox({});
  const probe = join(f.dir, 'probe');
  try {
    await until(() => fs.existsSync(build + '.ready'));
    f.env.FAKE_PIPELINE_PROBE_BARRIER = probe;
    const stale = launch(f.chat).catch(error => error);
    await until(() => fs.existsSync(probe + '.ready'));
    delete f.env.FAKE_PIPELINE_PROBE_BARRIER;
    fs.writeFileSync(build + '.release', '');
    await until(async () => (await f.service.capability()).sandbox.build.state === 'succeeded');
    const next = launch(f.newChat()).catch(error => error);
    const fresh = await Promise.race([next, wait(5000, null, { ref: false })]);
    fs.writeFileSync(probe + '.release', '');
    assert.ok((await stale).runId, 'the waiting launch refreshes its stale check');
    const after = await next;
    assert.ok(fresh?.runId && after.runId, after.message ?? 'waited on an outdated probe');
    assert.equal((await f.service.capability()).sandbox.image.present, true);
  } finally {
    fs.writeFileSync(build + '.release', '');
    fs.writeFileSync(probe + '.release', '');
  }
});

function archived(f, count, chat = f.chat) {
  const paths = [];
  for (let i = 0; i < count; i++) {
    const id = 'archive' + String(i).padStart(6, '0');
    const dir = join(f.runs(chat), id);
    fs.mkdirSync(dir, { recursive: true });
    const file = join(dir, 'status.json');
    fs.writeFileSync(file, JSON.stringify({ run_id: id, created_at: '2000-' + String(i).padStart(6, '0'),
      status: 'succeeded', task: 'Archived task ' + i, usage: { input_tokens: i } }));
    paths.push(file);
  }
  return paths;
}

for (const bigint of [false, true]) {
  test('a detached status during publication is looked up again before admission or removal, bigint=' + bigint, t => {
    const f = fixture(t);
    const [file] = archived(f, 1);
    const before = fs.lstatSync;
    let lookups = 0;
    t.mock.method(fs, 'lstatSync', (target, options) => {
      const stat = before(target, options);
      if (target === file && ++lookups === 1) {
        fs.writeFileSync(file + '.new', JSON.stringify({ status: 'awaiting_approval', task: 'Updated' }));
        fs.renameSync(file + '.new', file);
        stat.nlink = bigint ? 0n : 0;
      }
      return stat;
    });
    const removal = bigint ? { files: new Map(), cutoff: 0n, locked: true } : undefined;
    const rows = [...pipelineRows(f.dataDir, f.chat, null, removal)];
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'awaiting_approval');
    assert.equal(rows[0].task, 'Updated');
    assert.equal(lookups, 2);
  });

  test('a detached file cannot hide a new hard link or cause an unbounded wait, bigint=' + bigint, t => {
    const f = fixture(t);
    const [file] = archived(f, 1);
    const before = fs.lstatSync;
    let next, count;
    t.mock.method(fs, 'lstatSync', (target, options) => {
      const stat = before(target, options);
      if (target !== file) return stat;
      const links = count++ ? next : 0;
      if (links === null) return undefined;
      stat.nlink = bigint ? BigInt(links) : links;
      return stat;
    });
    const read = links => {
      next = links;
      count = 0;
      return metadata(file, false, false, bigint);
    };
    assert.throws(() => read(0), { status: 409 });
    assert.ok(count >= 2 && count <= 4);
    assert.throws(() => read(2), { status: 403 });
    assert.equal(count, 2);
    assert.equal(read(null), null);
  });
}

for (const bigint of [false, true]) {
  test('an ownership check cannot read a different revision of its record, bigint=' + bigint, t => {
    const f = fixture(t);
    const [file] = archived(f, 1);
    const observed = metadata(file, false, false, bigint);
    assert.equal(readPipelineRecord(file, observed).status, 'succeeded');
    fs.writeFileSync(file + '.new', JSON.stringify({ status: 'failed' }));
    fs.renameSync(file + '.new', file);
    assert.throws(() => readPipelineRecord(file, observed), { status: 409 });
    assert.equal(readPipelineRecord(file).status, 'failed');
  });
}

test('replacing a status during lookup cannot attach new bytes to an old cache signature', t => {
  const f = fixture(t);
  const [file] = archived(f, 1);
  const cache = createBriefCache(5, 4000);
  const before = fs.lstatSync;
  let changed = false;
  t.mock.method(fs, 'lstatSync', (target, options) => {
    const stat = before(target, options);
    if (target === file && !changed) {
      changed = true;
      fs.writeFileSync(file + '.new', JSON.stringify({ status: 'rejected' }));
      fs.renameSync(file + '.new', file);
    }
    return stat;
  });
  const first = cache();
  assert.equal([...pipelineRows(f.dataDir, f.chat, first)][0].status, 'rejected');
  assert.equal(changed, true);
  const now = before(file);
  assert.equal(first.previous.get(file)?.signature, [now.dev, now.ino, now.size, now.ctimeMs, now.mtimeMs].join('/'));
  assert.equal([...pipelineRows(f.dataDir, f.chat, cache())][0].status, 'rejected');
});

test('a change during the read cannot make a newer pending approval look complete', t => {
  const f = fixture(t);
  const [file] = archived(f, 1);
  const read = fs.readFileSync;
  let changed = false;
  t.mock.method(fs, 'readFileSync', (target, ...args) => {
    const result = read(target, ...args);
    if (!changed && typeof result === 'string' && result.includes('Archived task')) {
      changed = true;
      fs.writeFileSync(file, JSON.stringify({ status: 'awaiting_approval' }));
    }
    return result;
  });
  const [row] = pipelineRows(f.dataDir, f.chat);
  assert.ok(changed);
  assert.equal(row.status, 'awaiting_approval');
});

test('continuous replacement returns a bounded conflict without caching the unstable row', t => {
  const f = fixture(t);
  const [file] = archived(f, 1);
  const cache = createBriefCache(5, 4000)();
  const before = fs.lstatSync, open = fs.openSync, close = fs.closeSync;
  const descriptors = new Set();
  let changes = 0;
  t.mock.method(fs, 'lstatSync', (target, options) => {
    const stat = before(target, options);
    if (target === file) {
      assert.ok(++changes <= 10);
      fs.writeFileSync(file + '.new', JSON.stringify({ status: 'succeeded', updated_at: String(changes) }));
      fs.renameSync(file + '.new', file);
    }
    return stat;
  });
  t.mock.method(fs, 'openSync', (target, ...args) => {
    const fd = open(target, ...args);
    if (target === file) descriptors.add(fd);
    return fd;
  });
  t.mock.method(fs, 'closeSync', fd => {
    descriptors.delete(fd);
    return close(fd);
  });
  assert.throws(() => [...pipelineRows(f.dataDir, f.chat, cache)], { status: 409 });
  assert.ok(changes > 1 && changes <= 8);
  assert.equal(descriptors.size, 0);
  assert.equal(cache.previous.size, 0);
});

function reads(t) {
  const observed = t.mock.method(fs, 'openSync');
  return () => observed.mock.calls.map(call => call.arguments[0]).filter(file => typeof file === 'string' && file.endsWith('status.json'));
}

function summary(service, chat, cache) {
  const steps = service.listSteps(chat, cache());
  for (;;) {
    const step = steps.next();
    if (step.done) return service.snapshot(chat, step.value);
  }
}

test('live Pipeline summaries keep the current run but do not parse every archived status again', async t => {
  const f = fixture(t);
  const old = archived(f, 80);
  const cache = createBriefCache(500, 300000);
  summary(f.service, f.chat, cache);
  const barrier = f.env.FAKE_PIPELINE_GATE_BARRIER = join(f.dir, 'active');
  await f.service.start(f.project, f.chat, demo);
  try {
    await until(() => fs.existsSync(barrier + '.ready'));
    const expected = f.service.snapshot(f.chat);
    const files = reads(t);
    for (const service of [f.service, f.peer]) assert.deepEqual(summary(service, f.chat, cache), expected);
    assert.deepEqual(files().filter(file => old.includes(file)), []);
  } finally { fs.writeFileSync(barrier + '.release', ''); }
});

test('warm admission reads every status exactly once inside the final lock and still rejects a changed run before probing', async t => {
  const f = fixture(t, { onStarting() { throw Error('Stop before launch'); } });
  const old = archived(f, 30);
  const attempt = () => f.service.start(f.project, f.chat, demo);
  await assert.rejects(attempt, /Stop before launch/);
  const files = reads(t);
  let beforeLock;
  const lock = f.registry.locked;
  f.registry.locked = work => lock(() => {
    beforeLock = files().length;
    return work();
  });
  await assert.rejects(attempt, /Stop before launch/);
  assert.equal(beforeLock, 0);
  assert.deepEqual(files().sort(), old.sort());
  const before = fs.readFileSync(f.env.FAKE_PIPELINE_INVOCATIONS, 'utf8');
  fs.writeFileSync(old[5], JSON.stringify({ status: 'suspended' }));
  await assert.rejects(attempt, /non-terminal/);
  assert.equal(fs.readFileSync(f.env.FAKE_PIPELINE_INVOCATIONS, 'utf8'), before);
});

for (const change of ['gate', 'digest', 'status', 'resume']) test('reservation rechecks ' + change + ' after the async launch checks', async t => {
  const f = fixture(t);
  const { runId } = await f.service.start(f.project, f.chat, demo);
  await until(() => !f.lease());
  const file = join(f.runs(f.chat), runId, 'status.json');
  const status = JSON.parse(fs.readFileSync(file));
  const decision = { gate: 'plan', digest: status.pending.digest, decision: 'approve' };
  const action = change === 'resume' ? 'resume' : 'decision';
  if (change === 'resume') fs.writeFileSync(file, JSON.stringify({ ...status, status: 'suspended', pending: null }));
  const lock = f.registry.locked;
  let changed = false;
  f.registry.locked = work => lock(() => {
    if (!changed) {
      changed = true;
      if (change === 'gate') status.pending.gate = 'delivery';
      if (change === 'digest') status.pending.digest = 'b'.repeat(64);
      if (change === 'status') status.status = 'suspended';
      fs.writeFileSync(file, JSON.stringify(status));
    }
    return work();
  });
  await assert.rejects(f.service.action(f.chat, runId, action, change === 'resume' ? {} : decision), { status: 409 });
  assert.equal(changed, true);
  assert.ok(!f.lease());
  assert.doesNotMatch(fs.readFileSync(f.env.FAKE_PIPELINE_INVOCATIONS, 'utf8'), /"resume"/);
});

test('a late conflict cannot pass admission through warmed terminal hints, or evict another chat', async t => {
  const f = fixture(t);
  const old = archived(f, 18);
  const other = f.newChat();
  const neighbors = archived(f, 11, other);
  const cache = f.service.beginBriefs;
  for (const chat of [f.chat, other]) summary(f.service, chat, cache);
  const lock = f.registry.locked;
  f.registry.locked = work => lock(() => {
    fs.writeFileSync(old[5], JSON.stringify({ status: 'suspended' }));
    return work();
  });
  const files = reads(t);
  await assert.rejects(f.service.start(f.project, f.chat, demo), { status: 409 });
  assert.ok(!f.lease());
  assert.deepEqual(files().sort(), old.sort());
  summary(f.service, other, cache);
  assert.deepEqual(files().filter(file => neighbors.includes(file)), []);
  assert.doesNotMatch(fs.readFileSync(f.env.FAKE_PIPELINE_INVOCATIONS, 'utf8'), /"demo"/);
});

test('admission checks the oldest pending run, the current status of every record and one live lease per chat', async t => {
  const f = fixture(t);
  const old = archived(f, 4);
  const { activePipeline, orderRuns } = await import('../../src/core/pipeline-listing.js');
  const current = () => activePipeline(f.dataDir, f.chat);
  for (const times of [['2030', '2000'], ['same', 'same'], ['2040', undefined]]) {
    for (const [index, time] of times.entries()) fs.writeFileSync(old[index], JSON.stringify({ status: 'suspended', created_at: time }));
    const rows = orderRuns([...pipelineRows(f.dataDir, f.chat)]);
    assert.deepEqual(current(), rows.find(row => row.status === 'suspended'));
  }
  fs.writeFileSync(old.at(-1), '{');
  assert.throws(current, { status: 409 });
  fs.unlinkSync(old.at(-1));
  fs.linkSync(old[0], old.at(-1));
  assert.throws(current, { status: 403 });
  const other = f.newChat();
  const barrier = f.env.FAKE_PIPELINE_GATE_BARRIER = join(f.dir, 'active');
  try {
    const attempts = await Promise.allSettled([f.service, f.peer].map(client => client.start(f.project, other, demo)));
    assert.deepEqual(attempts.map(r => r.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(attempts.find(r => r.status === 'rejected').reason.status, 409);
    await until(() => fs.existsSync(barrier + '.ready'));
    assert.equal(readRunLease(other.hiveDir).runId, attempts.find(r => r.status === 'fulfilled').value.runId);
  } finally { fs.writeFileSync(barrier + '.release', ''); }
});

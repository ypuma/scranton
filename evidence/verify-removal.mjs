// Kill a fresh registry client at every observed filesystem publication.
// Never run against a real registry. This generates every case under .scratch.
import assert from 'node:assert/strict';
import { fakeAllocation } from '../tools/fake-pipeline-allocation.js';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

const base = resolve('.scratch/registry-removal');
fs.mkdirSync(base, { recursive: true });
const source = resolve(process.argv[2] || '.', 'src/core');
const [kind, name, cut] = process.argv.slice(3);
const dir = name && /^cut-[a-zA-Z0-9]+$/.test(name) ? join(base, name) : null;
const credentials = dir || base;
process.env.SCRANTON_CREDENTIALS_DIR = join(credentials, 'creds');
process.env.PI_CODING_AGENT_DIR = join(credentials, 'empty');
const { createProjectRegistry } = await import(pathToFileURL(join(source, 'projects.js')));
const { createPipelineSupervisor } = await import(pathToFileURL(join(source, 'pipeline-supervisor.js')));
const { prepareRemoval } = await import(pathToFileURL(join(source, '../server/project-removal.js')));
const idle = () => false;
async function prepare(registry, id, chat) {
  const supervisor = createPipelineSupervisor({ dataDir: registry.dataDir });
  const snapshot = new Map();
  const rows = chat ? [registry.getChat(id, chat)] : registry.walkChats(id, snapshot);
  return { snapshot, ...await prepareRemoval(rows, supervisor, idle, true, idle, idle) };
}
const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const registryAt = root => createProjectRegistry({ dataDir: join(root, 'data') });
const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function seed(root, mode) {
  const registry = registryAt(root);
  const workspace = join(root, 'work'), hive = join(root, 'external');
  const project = registry.addProject({ name: 'Test', workspace, create: true });
  const control = registry.addProject({ name: 'Other', workspace: join(root, 'other'), create: true });
  const neighbor = registry.createChat(control.id);
  const task = mode === 'task', mixed = ['mixed', 'project', 'desktop', 'private'].includes(mode);
  const chat = registry.createChat(task ? 'tasks' : project.id, task ? {} : { hiveDir: hive });
  const path = join(registry.dataDir, 'projects', chat.projectId, 'chats', chat.id);
  const retained = [], targets = [];
  function stamp(folder, file, keep = false) {
    fs.mkdirSync(folder, { recursive: true });
    const target = join(folder, file);
    fs.writeFileSync(target, 'preserve ' + file);
    if (keep) retained.push(target);
    return target;
  }
  stamp(workspace, 'live', true);
  stamp(neighbor.hiveDir, 'events.jsonl', true);
  stamp(chat.hiveDir, 'events.jsonl', true);
  retained.push(join(registry.dataDir, 'projects', control.id, 'chats', neighbor.id, 'chat.json'));
  if (task) {
    targets.push(stamp(registry.taskWorkspace(chat.id), 'private'));
  } else {
    for (const id of ['a'.repeat(32), 'b'.repeat(32)]) {
      const storage = join(root, 'isolation', id);
      const pointer = stamp(join(chat.hiveDir, 'isolation'), id + '.json');
      const marker = stamp(storage, '.scranton-isolation.json');
      const data = { v: 1, workspace, hiveDir: chat.hiveDir, runId: id, storage };
      write(pointer, data);
      write(marker, data);
      targets.push(pointer, marker);
    }
    if (mixed) {
      registry.updateChat(project.id, chat.id, { engine: 'pipeline' });
      registry.updateChat(project.id, chat.id, { engine: 'team' });
      const pipeline = join(path, 'pipeline'), workspaceRoot = join(mode === 'private' ? registry.dataDir : root, 'pipeline-workspaces');
      const status = stamp(join(pipeline, 'runs', 'abcd1234'), 'status.json');
      const meta = stamp(join(pipeline, 'requests'), 'abcd1234.json.launch.json');
      write(status, { status: 'failed', run_id: 'abcd5678' });
      write(meta, { workspaceRoot });
      stamp(join(workspaceRoot, 'abcd5678'), 'another', true);
      targets.push(status, meta, stamp(join(workspaceRoot, 'abcd1234'), 'owned'),
        stamp(workspaceRoot, '.scranton-sandbox-allocation-abcd1234.json'));
      fakeAllocation(join(pipeline, 'runs', 'abcd1234'), join(workspaceRoot, 'abcd1234'));
    }
  }
  const metadata = join(path, 'chat.json');
  if (mode === 'project') targets.push(metadata);
  const info = { id: chat.projectId, chat: chat.id, control: control.id, metadata, targets, retained,
    bytes: Object.fromEntries([...retained, ...targets, metadata].map(file => [file, digest(file)])) };
  write(join(root, 'fixture.json'), info);
  return info;
}

function kill() {
  if (process.platform === 'win32') process.exit(87);
  process.kill(process.pid, 'SIGKILL');
}

async function workerCut() {
  const { id } = read(join(dir, 'fixture.json'));
  const registry = createProjectRegistry({ dataDir: join(dir, 'data'), nonBlocking: true });
  const checks = await prepare(registry, id);
  const from = join(registry.dataDir, 'projects', id), rename = fs.renameSync;
  let folder;
  fs.renameSync = (file, to) => {
    rename(file, to);
    if (file === from) folder = join(to, 'bulk');
  };
  const pending = registry.removeProject(id, {
    deleteHistory: true, ...checks
  });
  fs.renameSync = rename;
  assert.ok(folder && fs.existsSync(folder));
  const timer = setInterval(() => {
    try {
      const remaining = fs.readdirSync(folder).length;
      if (remaining > 0 && remaining < 10000) kill();
    } catch { /* worker completed */ }
  }, 4);
  try { await pending; }
  finally { clearInterval(timer); }
  assert.fail('Did not interrupt a real worker between unlinks');
}

async function interrupt() {
  const { id, chat } = read(join(dir, 'fixture.json'));
  const nonBlocking = ['desktop', 'private'].includes(kind);
  const registry = createProjectRegistry({ dataDir: join(dir, 'data'), nonBlocking });
  const checks = await prepare(registry, id, kind === 'project' ? null : chat);
  const steps = [];
  function boundary(label) {
    steps.push(label);
    if (Number(cut) !== steps.length) return;
    kill();
  }
  for (const op of ['writeFileSync', 'linkSync', 'renameSync', 'unlinkSync', 'rmSync', 'fsyncSync']) {
    const real = fs[op];
    fs[op] = (...args) => {
      const label = op + ':' + (typeof args[0] === 'string' ? basename(args[0]) : 'fd');
      boundary('before ' + label);
      const result = real(...args);
      boundary('after ' + label);
      return result;
    };
  }
  const outcome = kind === 'project' ? await registry.removeProject(id, { deleteHistory: true, ...checks })
    : await registry.removeChat(id, chat, checks.isRunning, checks.cleanupChat);
  assert.ok(!outcome?.cleanupWarning);
  console.log(steps.length);
}

function verify(root, mode, info, complete) {
  const registry = registryAt(root);
  const { id, chat, control, bytes, metadata, retained, targets } = info;
  const listed = mode === 'project' ? registry.listProjects().some(row => row.id === id)
    : registry.listChats(id).some(row => row.id === chat);
  if (complete) assert.equal(listed, false);
  for (const file of retained) assert.equal(digest(file), bytes[file]);
  if (listed) for (const file of [metadata, ...targets]) assert.equal(digest(file), bytes[file]);
  const records = join(registry.dataDir, '.removals');
  const names = fs.existsSync(records) ? fs.readdirSync(records) : [];
  const before = names.map(name => digest(join(records, name)));
  const files = fs.readdirSync(root, { recursive: true });
  const staged = files.some(file => basename(file).startsWith('.removed-'));
  if (!listed) {
    const remains = staged || targets.some(file => fs.existsSync(file));
    if (remains) assert.equal(names.length, 1, 'cleanup interrupted without a receipt');
    if (complete) {
      assert.equal(remains, false);
      assert.equal(names.length, 0);
    }
    if (names.length) {
      const receipt = read(join(records, names[0]));
      for (const file of targets) {
        const planned = receipt.targets.find(row => file === row.source || file.startsWith(row.source + sep));
        assert.ok(planned, 'unrecorded target ' + relative(root, file));
      }
    }
  }
  registry.renameProject(control, 'Still usable');
  assert.equal(registry.getProject(control).name, 'Still usable');
  assert.deepEqual(names.map(name => digest(join(records, name))), before);
  for (const file of retained) assert.equal(digest(file), bytes[file]);
  return listed ? 'before' : 'after';
}

if (dir) {
  process.env.SCRANTON_ISOLATION_ROOT = join(dir, 'isolation');
  process.env.SCRANTON_PIPELINE_WORKSPACE_ROOT = join(kind === 'private' ? join(dir, 'data') : dir, 'pipeline-workspaces');
  if (kind === 'worker') await workerCut();
  else await interrupt();
} else {
  const report = {};
  for (const mode of ['chat', 'project', 'mixed', 'task', 'desktop', 'private']) {
    const row = report[mode] = { before: 0, after: 0 };
    let count = 0;
    for (let index = 0; index <= count; index++) {
      const root = fs.mkdtempSync(join(base, 'cut-'));
      try {
        const info = seed(root, mode);
        const child = spawnSync(process.execPath, [import.meta.filename, resolve(source, '../..'), mode, basename(root), String(index)],
          { encoding: 'utf8', timeout: 15000 });
        assert.ifError(child.error);
        if (!index) {
          assert.equal(child.status, 0, child.stderr);
          count = Number(child.stdout);
          assert.ok(count > 10 && count <= 500);
        } else {
          assert.ok(process.platform === 'win32' ? child.status === 87 : child.signal === 'SIGKILL', child.stderr);
        }
        const state = verify(root, mode, info, !index);
        if (index) row[state]++;
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }
    assert.ok(row.before > 0 && row.after > 0);
  }
  const root = fs.mkdtempSync(join(base, 'cut-'));
  try {
    const info = seed(root, 'project');
    const folder = join(root, 'data', 'projects', info.id, 'bulk');
    fs.mkdirSync(folder);
    for (let i = 0; i < 10000; i++) fs.writeFileSync(join(folder, 'file-' + i), 'x');
    const child = spawnSync(process.execPath, [import.meta.filename, resolve(source, '../..'), 'worker', basename(root)],
      { encoding: 'utf8', timeout: 30000 });
    assert.ifError(child.error);
    assert.ok(process.platform === 'win32' ? child.status === 87 : child.signal === 'SIGKILL', child.stderr);
    assert.equal(verify(root, 'project', info, false), 'after');
    report.worker = { after: 1 };
  } finally { fs.rmSync(root, { force: true, recursive: true }); }
  console.log(JSON.stringify({ node: process.version, os: process.platform, report }, null, 2));
}

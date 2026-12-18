import './isolation-test-root.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runCli } from '../../src/core/cli.js';
import { Orchestrator } from '../../src/core/orchestrator.js';
import { createProjectRegistry, defaultDataDir } from '../../src/core/projects.js';
import { quotePathArgument } from '../../src/core/run-summary.js';

function fixture(t) {
  const root = path.resolve('.scratch/multiproject-backend'); fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir;
}
function io(dir) {
  let text = ''; const stream = { isTTY: false, write(s) { text += s; } };
  const env = Object.fromEntries(['MICHAEL', 'DWIGHT', 'ANGELA'].flatMap((role) => [[`SCRANTON_${role}_PROVIDER`, 'openai'], [`SCRANTON_${role}_MODEL`, 'test-model']]));
  return { cwd: dir, env, stdout: stream, stderr: stream, get text() { return text; } };
}
test('projects CLI adds/lists/removes and chats lists using the explicit data directory', async (t) => {
  const dir = fixture(t), data = path.join(dir, 'data'), ws = path.join(dir, 'ws');
  let output = io(dir);
  assert.equal(await runCli(['projects', 'add', 'One', '--data', data, '--workspace', ws, '--create', '--json'], output), 0);
  const p = JSON.parse(output.text).project;
  output = io(dir); assert.equal(await runCli(['projects', 'list', '--data', data, '--json'], output), 0); assert.equal(JSON.parse(output.text).projects[0].id, p.id);
  assert.equal(JSON.parse(output.text).dataDir, data);
  output = io(dir); assert.equal(await runCli(['chats', p.id, '--data', data, '--json'], output), 0); assert.deepEqual(JSON.parse(output.text).chats, []);
  output = io(dir); assert.equal(await runCli(['projects', 'remove', p.id, '--data', data, '--delete-history'], output), 0);
  assert.ok(fs.statSync(ws).isDirectory());
});
// Restoring runCli's project/chat fallback reaches the invalid config/registry instead of this refusal.
test('run CLI refuses implicit data before reading workspace settings or the default registry', async (t) => {
  const dir = fixture(t), appdata = path.join(dir, 'appdata'), data = defaultDataDir({ APPDATA: appdata, XDG_DATA_HOME: appdata, HOME: appdata });
  fs.writeFileSync(path.join(dir, 'scranton.config.json'), '{broken');
  fs.writeFileSync(path.join(dir, '.env'), 'SCRANTON_DATA=workspace-data\n');
  for (const selection of [['--project', 'project-id'], ['--chat', 'chat-id']]) {
    const output = io(dir); Object.assign(output.env, { APPDATA: appdata, XDG_DATA_HOME: appdata, HOME: appdata });
    assert.equal(await runCli(['run', 'goal', ...selection], output), 2);
    assert.match(output.text, /--project and --chat require --data or inherited SCRANTON_DATA/);
    assert.ok(output.text.includes(`scranton run "<request>" --data ${quotePathArgument(data)} --project ${selection[0] === '--project' ? 'project-id' : '<id>'}`), output.text);
    if (selection[0] === '--chat') assert.ok(output.text.includes('--chat chat-id'));
    assert.equal(fs.existsSync(data), false);
  }
});

test('run CLI selects project/chat and passes bounded context string to orchestrator', async (t) => {
  const dir = fixture(t), data = path.join(dir, 'data'), ws = path.join(dir, 'ws'); fs.mkdirSync(ws);
  const r = createProjectRegistry({ dataDir: data }), p = r.addProject({ name: 'Project', workspace: ws }), c = r.createChat(p.id);
  const context = path.join(dir, 'context.json'); fs.writeFileSync(context, JSON.stringify({ v: 1, text: 'Earlier thread' }));
  const invocations = [];
  t.mock.method(Orchestrator.prototype, 'run', async function (request) { invocations.push({ request, hive: this.config.hiveDir, workspace: this.config.workspace, context: this.threadContext }); return { status: 'success' }; });
  const output = io(dir);
  assert.equal(await runCli(['run', '--data', data, '--project', p.id, '--chat', c.id, '--thread-context', context, 'new goal'], output), 0, output.text);
  assert.deepEqual(invocations[0], { request: 'new goal', hive: c.hiveDir, workspace: ws, context: 'Earlier thread' });
  assert.equal(await runCli(['run', '--data', data, '--project', p.id, 'another goal'], io(dir)), 0);
  assert.equal(r.listChats(p.id).length, 2);
  fs.writeFileSync(context, '{"v":1,"text":42}');
  assert.equal(await runCli(['run', '--thread-context', context, 'goal'], io(dir)), 2);
});

test('projects and chats print readable text by default and JSON with --json', async (t) => {
  const dir = fixture(t), data = path.join(dir, 'data'), ws = path.join(dir, 'ws');
  let output = io(dir);
  assert.equal(await runCli(['projects', 'list', '--data', data], output), 0);
  assert.match(output.text, /^No projects yet\. Add one: scranton projects add/);
  output = io(dir);
  assert.equal(await runCli(['projects', 'add', 'Readable', '--data', data, '--workspace', ws, '--create'], output), 0);
  const id = /Project added: (\S+)/.exec(output.text)[1];
  assert.ok(output.text.includes(`--project ${id}`));
  output = io(dir); assert.equal(await runCli(['projects', 'list', '--data', data], output), 0);
  assert.ok(output.text.startsWith(`${id}  Readable  `)); assert.throws(() => JSON.parse(output.text));
  output = io(dir); assert.equal(await runCli(['chats', id, '--data', data], output), 0); assert.equal(output.text, 'No chats yet.\n');
});

test('the CLI distinguishes a completed removal with leftover private storage from a refusal', async t => {
  const dir = fixture(t), dataDir = path.join(dir, 'data');
  const registry = createProjectRegistry({ dataDir });
  const project = registry.addProject({ name: 'One', workspace: path.join(dir, 'ws'), create: true });
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === path.join(dataDir, 'projects', project.id)) throw Error('folder in use');
    return rename(from, to);
  });
  const output = io(dir);
  assert.equal(await runCli(['projects', 'remove', project.id, '--data', dataDir, '--delete-history'], output), 0);
  assert.deepEqual(registry.listProjects(), []);
  assert.match(output.text, /private files may remain/);
  assert.match(output.text, /\.removals\/[a-f0-9-]+\.json/);
  assert.ok(!output.text.includes(dataDir));
});

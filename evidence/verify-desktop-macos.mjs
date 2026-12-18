// Launch the installed sidecar like the Mac shell, in an empty private profile.
// Exercise the HTTP and shutdown contracts across complete process restarts.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { desktopEnv } from './mac-bundle.mjs';

assert.equal(process.platform, 'darwin');
const app = fs.realpathSync(process.argv[2]);
const node = join(app, 'Contents/MacOS/scranton-node');
assert.equal(fs.realpathSync(process.execPath), node);
const root = join(app, 'Contents/Resources/app');
const parent = resolve(import.meta.dirname, '../.scratch/pipeline');
fs.mkdirSync(parent, { recursive: true });
const folder = fs.mkdtempSync(join(parent, 'desktop-'));
const home = join(folder, 'Mac User');
const data = join(home, 'Library/Application Support/dev.scranton.desktop');
const project = join(home, 'Documents/Sample code');
const envFile = join(data, '.env');
const env = {
  ...desktopEnv(app, home), HOME: home, USERPROFILE: home, LANG: 'en_US.UTF-8', TMPDIR: join(folder, 'temp'),
  SCRANTON_CREDENTIALS_DIR: join(folder, 'credentials'), PI_CODING_AGENT_DIR: join(folder, 'pi'),
  SCRANTON_PIPELINE_WORKSPACE_ROOT: join(folder, 'workspaces'), SCRANTON_ENV_FILE: envFile,
  SCRANTON_FAKE_MODE: '1', SCRANTON_FAKE_SCENARIO: 'happy', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
};
for (const dir of [data, project, env.TMPDIR, env.SCRANTON_CREDENTIALS_DIR, env.PI_CODING_AGENT_DIR]) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}
const load = file => fs.readFileSync(file, 'utf8');
const timing = [];
let child, exit, url;
function timeout(promise, ms, message) {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}
async function launch() {
  const started = performance.now();
  child = spawn(node, ['--env-file-if-exists=' + envFile, join(root, 'bin/scranton.js'), 'app-server',
    '--data', data, '--legacy-workspace', join(home, 'Documents/Scranton/workspace')], {
    cwd: root, env, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const reader = createInterface({ input: child.stdout });
  exit = new Promise((ok, fail) => child.once('close', ok).once('error', fail));
  const line = new Promise((ok, fail) => {
    reader.once('line', ok);
    reader.once('close', () => fail(new Error('closed without a ready line')));
  });
  const ready = JSON.parse(await timeout(line, 20000, 'desktop startup'));
  assert.ok(ready.ready && ready.pid === child.pid);
  assert.match(ready.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  url = ready.url;
  timing.push({ readyMs: Math.round(performance.now() - started) });
  for (const asset of ['index.html', 'app/app.js', 'app/app.css']) {
    const response = await fetch(url + '/' + (asset === 'index.html' ? '' : asset));
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), fs.readFileSync(join(root, 'visualizer/public', asset)));
  }
}
async function close(reason) {
  const started = performance.now();
  child.stdin.end(reason === 'quit' ? 'quit\n' : '');
  assert.equal(await timeout(exit, 5000, 'desktop shutdown'), 0);
  Object.assign(timing.at(-1), { reason, exitMs: Math.round(performance.now() - started) });
  child = null;
}
async function api(route, body, status = 200, revision) {
  const headers = { 'X-Scranton-Client': '1', 'Content-Type': 'application/json' };
  if (revision) headers['If-Match'] = '"' + revision + '"';
  const res = await fetch(url + '/api/' + route, {
    method: body ? 'POST' : 'GET', body: JSON.stringify(body), headers, signal: AbortSignal.timeout(15000),
  });
  const result = await res.json();
  if (status === 'starting' && res.status === 404 && result.error === 'Pipeline status not found') return {};
  assert.equal(res.status, status === 'starting' ? 200 : status, route + ' ' + JSON.stringify(result).slice(0, 400));
  return result;
}
async function wait(read, accept) {
  const start = performance.now();
  let last;
  do {
    last = await read();
    if (accept(last)) return last;
    await delay(65);
  } while (performance.now() - start < 30000);
  throw new Error('Timeout ' + JSON.stringify(last).slice(0, 420));
}

try {
  fs.writeFileSync(join(project, 'notes.txt'), 'Keep this project untouched.\n');
  let projectChecks = 0;
  function verifyProject() {
    assert.deepEqual(fs.readdirSync(project), ['notes.txt']);
    assert.equal(load(join(project, 'notes.txt')), 'Keep this project untouched.\n');
    projectChecks++;
  }
  await launch();
  const { project: { id } } = await api('projects', { name: 'Mac demo', workspace: project }, 201);
  const chats = 'projects/' + id + '/chats';
  const { chat: a } = await api(chats, { title: 'Recovery' }, 201);
  const { chat: b } = await api(chats, { title: 'Arithmetic', engine: 'pipeline' }, 201);
  const team = chats + '/' + a.id + '/';
  const control = () => api(team + 'control');
  async function question(scenario) {
    await api(team + 'runs', { demo: { scenario, delayMs: 0 } }, 202);
    return wait(control, s => s.pendingHuman && s.run?.revision);
  }
  const first = await question('breaker');
  const sample = runId => join(data, 'projects', id, 'chats', a.id, 'demo-' + runId);
  assert.equal(first.run.workspace, sample(first.run.runId));
  const feedback = { decision: 'feedback', feedback: 'Use the current directory', runId: first.run.runId,
    requestSeq: first.pendingHuman.requestSeq };
  await api(team + 'hitl', feedback, 202, first.run.revision);
  const ended = await wait(control, s => !s.run && s.lastExit?.runId === first.run.runId);
  assert.equal(ended.lastExit.exitCode, 0);
  assert.equal((await api(team + 'runs')).runs.find(row => row.runId === first.run.runId)?.simulated, true);
  verifyProject();
  const pipe = chats + '/' + b.id + '/pipeline/runs';
  const run = await api(pipe, { task: 'Check the calculation', demo: true, demoScenario: 'basic', conversation: true,
    sandbox: { mode: 'scranton', windowsMode: 'strict' }, delivery: 'apply' }, 202);
  const detail = pipe + '/' + run.runId;
  let announced = false;
  const state = async () => {
    const current = await api(detail, undefined, announced ? 200 : 'starting');
    if (current.status) announced = true;
    if (current.launchError || current.status?.failure) throw new Error(JSON.stringify(current.launchError ?? current.status.failure));
    return current;
  };
  const gate = name => wait(state, s => !s.live && s.status?.pending?.gate === name);
  const source = join(data, 'projects', id, 'chats', b.id, 'pipeline/runs', run.runId, 'demo-source/calculator.py');
  let rejected = 0;
  for (const name of ['plan', 'delivery']) {
    const review = await gate(name);
    assert.equal(review.status.simulated, true);
    const { digest } = review.status.pending;
    if (name === 'delivery') {
      const current = await question('blocked');
      assert.notEqual(current.run.revision, first.run.revision);
      assert.equal(current.run.workspace, sample(current.run.runId));
      assert.notEqual(current.run.workspace, first.run.workspace);
      await api(team + 'hitl', feedback, 412, first.run.revision);
    }
    await close(name === 'plan' ? 'quit' : 'EOF');
    await launch();
    assert.equal((await gate(name)).status.pending.digest, digest);
    assert.equal(load(source), 'def add(a, b):\n    return a - b\n');
    const decide = (digest, expected) => api(detail + '/decision', { decision: 'approve', gate: name, digest }, expected);
    await decide('0'.repeat(64), 409);
    rejected++;
    assert.equal(load(source), 'def add(a, b):\n    return a - b\n');
    verifyProject();
    await decide(digest, 202);
  }
  const finished = await wait(state, s => !s.live && s.status?.status === 'succeeded');
  assert.equal(finished.status.sandbox.backend, 'seatbelt');
  assert.equal(finished.status.sandbox.isolated, true);
  assert.equal(load(source), 'def add(a, b):\n    return a + b\n');
  const events = load(join(data, 'projects', id, 'chats', a.id, 'hive/events.jsonl')).trimEnd().split('\n').map(JSON.parse);
  assert.equal(events.at(-1).type, 'run_finished');
  assert.equal(events.at(-1).status, 'aborted');
  const after = await control();
  assert.ok(!after.run && !after.recoveryRequired && !after.pendingHuman);
  const pipeline = await api(chats + '/' + b.id + '/pipeline');
  assert.equal(pipeline.runs.find(row => row.runId === run.runId)?.simulated, true);
  const runs = (await api(team + 'runs')).runs;
  assert.equal(runs.length, 2);
  assert.ok(runs.every(r => r.simulated));
  verifyProject();
  await close('quit');
  console.log(JSON.stringify({ timing, rejected, projectChecks, team: 'feedback, stale reply and shutdown verified', pipeline: 'delivered' }));
} finally {
  if (child) {
    child.stdin.destroy();
    child.kill('SIGTERM');
    await timeout(exit, 6000, 'cleanup').catch(() => child.kill('SIGKILL'));
  }
  fs.rmSync(folder, { recursive: true, force: true });
}

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { tempDir } from './helpers.js';
import { cmdPipeline } from '../../src/core/pipeline-cli.js';
import { createProjectRegistry } from '../../src/core/projects.js';

const auth = { listAccounts: () => [{ id: 'openai', label: 'OpenAI', kind: 'api_key', status: 'signed_in' }], resolveAuth: async () => ({ type: 'api_key', key: 'test-cli-skills-key-3b7e' }), close() {} };

// The real supervisor against the fake engine: the one-shot CLI, a real run, then the learner it starts.
function setup(t, { library = true, env = {}, onOut = () => {} } = {}) {
  const dir = tempDir(t, 'pipeline-cli-skills-'), ws = path.join(dir, 'ws'), data = path.join(dir, 'data'), calls = path.join(dir, 'calls.jsonl');
  fs.mkdirSync(ws); fs.mkdirSync(path.join(dir, 'tmp'));
  const registry = createProjectRegistry({ dataDir: data });
  const project = registry.addProject({ name: 'calc', workspace: ws });
  const lib = path.join(data, 'projects', project.id, 'skills');
  if (library) { fs.mkdirSync(lib, { recursive: true }); fs.writeFileSync(path.join(lib, 'library.json'), JSON.stringify({ schema: 1, revision: 1, settings: { mode: 'auto' }, skills: [] })); }
  const runEnv = { ...process.env, SCRANTON_PIPELINE_COMMAND: JSON.stringify([process.execPath, path.resolve('tools/fake-pipeline.js')]),
    SCRANTON_PIPELINE_WORKSPACE_ROOT: path.join(dir, 'workspaces'), FAKE_PIPELINE_INVOCATIONS: calls, FAKE_PIPELINE_SLOW_MS: '0',
    TEMP: path.join(dir, 'tmp'), TMP: path.join(dir, 'tmp'), TMPDIR: path.join(dir, 'tmp'), ...env };
  const io = { out: '', err: '' };
  const run = () => cmdPipeline('Fix add', { project: project.id, model: 'openai/gpt-4o', yes: true, patch: true, sandbox: 'host', 'trusted-host': true, check: ['test=node -e 0'] },
    { dataDir: data, agents: {} },
    { stdout: { write: (s) => { io.out += s; onOut(s); } }, stderr: { write: (s) => { io.err += s; } }, stdin: new PassThrough(), env: runEnv, auth, pollMs: 20 });
  const invocations = () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse) : [];
  const learns = () => invocations().filter((a) => a[0] === 'skills');
  return { io, run, learns, invocations, lib };
}

test('pipeline CLI waits for the learner cycle its run started and prints its result', async (t) => {
  const f = setup(t);
  const code = await f.run();
  assert.equal(code, 0, f.io.err);
  assert.match(f.io.out, /Outcome: succeeded/);
  assert.equal(f.learns().length, 1);
  assert.equal(f.learns()[0][1], 'learn');
  assert.equal(f.io.err, 'Learning from this run (skills)...\nSkills: no new proposal\n');
  assert.doesNotMatch(f.io.out, /Skills|Learning/, 'the learning result goes to stderr only');
});

test('pipeline CLI awaits a slow learner instead of aborting it', async (t) => {
  const f = setup(t, { env: { FAKE_PIPELINE_SKILLS_SLOW_MS: '1500' } });
  const started = Date.now();
  assert.equal(await f.run(), 0, f.io.err);
  assert.ok(Date.now() - started >= 1500);
  assert.equal(f.learns().length, 1);
  assert.match(f.io.err, /Skills: no new proposal\n$/);
});

test('a failing learner never changes the exit code, for a succeeded or a failed run', async (t) => {
  const ok = setup(t, { env: { FAKE_PIPELINE_SKILLS_FAIL: '1' } });
  assert.equal(await ok.run(), 0, ok.io.err);
  assert.match(ok.io.err, /^Learning from this run \(skills\)\.\.\.\nSkills: learning failed: Forced skills failure fake learner stderr\n$/);
  const failed = setup(t, { env: { FAKE_PIPELINE_FAIL: '1', FAKE_PIPELINE_SKILLS_FAIL: '1' } });
  assert.equal(await failed.run(), 1);
  assert.match(failed.io.out, /Outcome: failed/);
  assert.match(failed.io.err, /Skills: learning failed: Forced skills failure/);
  assert.equal(failed.learns().length, 1);
});

test('Ctrl-C while waiting stops the learner and keeps the run exit code', async (t) => {
  const f = setup(t, { env: { FAKE_PIPELINE_SKILLS_SLOW_MS: '20000' } });
  const pending = f.run();
  const deadline = Date.now() + 20000;
  while (!f.io.err.includes('Learning from this run') && Date.now() < deadline) await sleep(20);
  const started = Date.now();
  process.emit('SIGINT');
  assert.equal(await pending, 0, f.io.err);
  assert.ok(Date.now() - started < 10000, 'the learner is aborted, not awaited');
  assert.match(f.io.err, /Stopping the skill learner\.\.\.\nSkills: learning failed: Skill learner cancelled\n$/);
});

test('without a library the run only records its outcome; the CLI neither learns nor waits nor prints a learning line', async (t) => {
  const f = setup(t, { library: false });
  assert.equal(await f.run(), 0, f.io.err);
  assert.deepEqual(f.learns(), []);
  assert.doesNotMatch(f.io.out + f.io.err, /Skills|Learning/);
  assert.equal(f.io.err, '');
  assert.equal(fs.readFileSync(path.join(f.lib, 'experience.jsonl'), 'utf8').trim().split('\n').length, 1);
  assert.equal(fs.existsSync(path.join(f.lib, 'library.json')), false);
});

test('Ctrl-C after the run is terminal sends no cancel, skips the learner and keeps the run exit code', async (t) => {
  let interrupted = false;
  // The summary is written once the run is terminal and before the CLI waits for the learner.
  const f = setup(t, { env: { FAKE_PIPELINE_FAIL: '1', FAKE_PIPELINE_SKILLS_SLOW_MS: '20000' }, onOut: (s) => { if (!interrupted && s.includes('Outcome:')) { interrupted = true; process.emit('SIGINT'); } } });
  const started = Date.now();
  assert.equal(await f.run(), 1, f.io.err);
  assert.ok(interrupted);
  assert.ok(Date.now() - started < 10000, 'the CLI does not wait for the learner');
  assert.doesNotMatch(f.io.err, /Cancel|Learning from this run|no new proposal/);
  assert.match(f.io.err, /Stopping the skill learner\.\.\.\n$/);
  assert.equal(f.invocations().some((a) => a[0] === 'cancel'), false, 'no cancel for a finished run');
});

for (const signal of ['SIGTERM', 'SIGHUP']) {
  test(`${signal} while waiting stops the learner like Ctrl-C`, { skip: process.platform === 'win32' && 'POSIX signals' }, async (t) => {
    const f = setup(t, { env: { FAKE_PIPELINE_SKILLS_SLOW_MS: '20000' } });
    const pending = f.run();
    const deadline = Date.now() + 20000;
    while (!f.io.err.includes('Learning from this run') && Date.now() < deadline) await sleep(20);
    const started = Date.now();
    process.emit(signal);
    assert.equal(await pending, 0, f.io.err);
    assert.ok(Date.now() - started < 10000, 'the learner is aborted, not awaited');
    assert.match(f.io.err, /Stopping the skill learner\.\.\.\nSkills: learning failed: Skill learner cancelled\n$/);
    assert.equal(process.listenerCount(signal), 0, 'the handler is removed after the command');
  });
}

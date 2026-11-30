import '../core/isolation-test-root.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createProjectRegistry } from '../../src/core/projects.js';
import { createPipelineSupervisor } from '../../src/core/pipeline-supervisor.js';
import { engineArgs } from '../../src/core/skills-cli.js';

const key = 'test-skills-key-never-expose-5d21aa';
const models = Object.fromEntries(['planner', 'implementer', 'reviewer'].map((r) => [r, { provider: 'openai', model: 'gpt-4o' }]));
const hostRun = { task: 'Skills fixture', models, sandbox: { mode: 'host', trustHost: true }, delivery: 'patch' };
const auth = { listAccounts: () => [{ id: 'openai', label: 'OpenAI', kind: 'api_key', status: 'signed_in' }], resolveAuth: async () => ({ type: 'api_key', key }), close() {} };
const lines = (file) => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];

function setup(t, { library = false, env = {}, chats = 1 } = {}) {
  const base = path.resolve('.scratch/skills-node/tests'); fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'sup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, 'data'), workspace = path.join(dir, 'source'), invocations = path.join(dir, 'invocations.jsonl');
  fs.mkdirSync(workspace); fs.mkdirSync(path.join(dir, 'tmp'));
  const registry = createProjectRegistry({ dataDir }), project = registry.addProject({ name: 'Skills', workspace });
  const chatList = Array.from({ length: chats }, () => registry.createChat(project.id, { engine: 'pipeline' }));
  const lib = path.join(dataDir, 'projects', project.id, 'skills');
  if (library) { fs.mkdirSync(lib, { recursive: true }); fs.writeFileSync(path.join(lib, 'library.json'), JSON.stringify({ schema: 1, revision: 1, settings: { mode: 'auto' }, skills: [] })); }
  const runEnv = { ...process.env, SCRANTON_PIPELINE_COMMAND: JSON.stringify([process.execPath, path.resolve('tools/fake-pipeline.js')]),
    SCRANTON_PIPELINE_WORKSPACE_ROOT: path.join(dir, 'workspaces'), FAKE_PIPELINE_INVOCATIONS: invocations, FAKE_PIPELINE_SLOW_MS: '0',
    TEMP: path.join(dir, 'tmp'), TMP: path.join(dir, 'tmp'), TMPDIR: path.join(dir, 'tmp'), ...env };
  const supervisor = createPipelineSupervisor({ dataDir, env: runEnv, auth, agentsMd: true });
  t.after(() => supervisor.close());
  const pipelineDir = (chat = chatList[0]) => path.join(dataDir, 'projects', project.id, 'chats', chat.id, 'pipeline');
  async function until(predicate, label) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) { const v = await predicate(); if (v) return v; await sleep(25); }
    assert.fail(`Timed out: ${label}`);
  }
  const settled = (id, chat = chatList[0]) => until(() => {
    const run = supervisor.list(chat).runs.find((r) => r.runId === id);
    return run && ['succeeded', 'failed', 'rejected', 'cancelled', 'awaiting_approval'].includes(run.status) && !supervisor.snapshot(chat).run ? run : null;
  }, `run ${id} settles`);
  const learns = () => lines(invocations).filter((a) => a[0] === 'skills');
  const learned = () => until(() => { const s = supervisor.skills(project.id); return s.lastLearn && !s.learning ? s : null; }, 'learner finishes');
  const decide = async (id, chat = chatList[0]) => {
    const s = JSON.parse(fs.readFileSync(path.join(pipelineDir(chat), 'runs', id, 'status.json')));
    await supervisor.action(chat, id, 'decision', { gate: s.pending.gate, digest: s.pending.digest, decision: 'approve' });
  };
  return { dir, dataDir, project, chats: chatList, lib, supervisor, pipelineDir, settled, learns, learned, decide, until, invocations };
}

test('Skills: without a library real runs record outcomes, demo runs carry nothing, and the learner never starts', async (t) => {
  const f = setup(t, { env: { FAKE_PIPELINE_FAIL: '1' }, chats: 2 });
  const { runId } = await f.supervisor.start(f.project, f.chats[0], hostRun);
  assert.equal((await f.settled(runId)).status, 'failed');
  const config = JSON.parse(fs.readFileSync(path.join(f.pipelineDir(), 'requests', runId + '.json')));
  assert.deepEqual(config.skills, { enabled: true, library: f.lib });
  assert.equal(lines(path.join(f.lib, 'experience.jsonl')).length, 1);
  assert.equal(fs.existsSync(path.join(f.lib, 'library.json')), false);
  const demo = await f.supervisor.start(f.project, f.chats[1], { task: 'Demo', demo: true, sandbox: { mode: 'host' }, delivery: 'patch' });
  await f.settled(demo.runId, f.chats[1]);
  assert.equal(fs.existsSync(path.join(f.pipelineDir(f.chats[1]), 'requests', demo.runId + '.json')), false);
  assert.equal('skills' in JSON.parse(fs.readFileSync(path.join(f.pipelineDir(f.chats[1]), 'runs', demo.runId, 'config.json'))), false);
  await sleep(300);
  assert.deepEqual(f.learns(), [], 'recording alone never calls the learner');
  assert.deepEqual(f.supervisor.skills(f.project.id), { library: f.lib, enabled: false, recording: true, learning: false, lastLearn: null });
});

test('Skills: a library switched off still attaches; the engine ignores it and no learner ingests the run', async (t) => {
  const f = setup(t, { env: { FAKE_PIPELINE_FAIL: '1' } });
  await f.supervisor.skillsCommand(engineArgs('off', f.lib, {}));
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.lib, 'library.json'))).settings.mode, 'off');
  const { runId } = await f.supervisor.start(f.project, f.chats[0], hostRun);
  assert.equal((await f.settled(runId)).status, 'failed');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.pipelineDir(), 'requests', runId + '.json'))).skills, { enabled: true, library: f.lib });
  assert.equal(fs.existsSync(path.join(f.lib, 'experience.jsonl')), false);
  await sleep(300);
  assert.deepEqual(f.learns().map((a) => a[1]), ['configure'], 'status.skills.enabled false starts no learner');
  assert.equal(f.supervisor.skills(f.project.id).recording, false);
});

test('Skills: a library attaches to real runs, and one learner cycle follows the terminal transition only', async (t) => {
  const envFile = path.resolve('.scratch/skills-node/tests', `env-${process.pid}.jsonl`);
  fs.rmSync(envFile, { force: true }); t.after(() => fs.rmSync(envFile, { force: true }));
  const f = setup(t, { library: true, env: { FAKE_PIPELINE_SKILLS_ENV: envFile }, chats: 2 });
  const { runId } = await f.supervisor.start(f.project, f.chats[0], hostRun);
  assert.equal((await f.settled(runId)).status, 'awaiting_approval');
  const request = path.join(f.pipelineDir(), 'requests', runId + '.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(request)).skills, { enabled: true, library: f.lib });
  await sleep(200);
  assert.deepEqual(f.learns(), [], 'a gate is not a terminal status');
  await f.decide(runId);
  assert.equal((await f.settled(runId)).status, 'succeeded');
  const state = await f.learned();
  const runDir = path.join(f.pipelineDir(), 'runs', runId);
  assert.deepEqual(f.learns(), [['skills', 'learn', '--library', f.lib, '--run-dir', runDir, '--config', request, '--learner', 'planner', '--real-calls', '--gate', 'core', '--max-seconds', '240', '--parent-guard']]);
  assert.equal(state.lastLearn.ok, true);
  assert.equal(state.lastLearn.result.ingested, 1);
  assert.ok(Number.isFinite(Date.parse(state.lastLearn.at)));
  // The learner gets the run's own planner credential, which the plain engine environment strips.
  assert.deepEqual(lines(envFile), [['SCRANTON_PIPELINE_KEY_IMPLEMENTER', 'SCRANTON_PIPELINE_KEY_PLANNER', 'SCRANTON_PIPELINE_KEY_REVIEWER']]);
  assert.equal(JSON.stringify(state).includes(key), false);
  await assert.rejects(f.supervisor.action(f.chats[0], runId, 'resume', {}), { status: 409 });
  // Demo runs never carry skills and never learn.
  const demo = await f.supervisor.start(f.project, f.chats[1], { task: 'Demo', demo: true, sandbox: { mode: 'host' }, delivery: 'patch' });
  assert.equal((await f.settled(demo.runId, f.chats[1])).status, 'awaiting_approval');
  await f.decide(demo.runId, f.chats[1]);
  assert.equal((await f.settled(demo.runId, f.chats[1])).status, 'succeeded');
  assert.equal(fs.existsSync(path.join(f.pipelineDir(f.chats[1]), 'requests', demo.runId + '.json')), false);
  assert.equal('skills' in JSON.parse(fs.readFileSync(path.join(f.pipelineDir(f.chats[1]), 'runs', demo.runId, 'config.json'))), false);
  await sleep(300);
  assert.equal(f.learns().length, 1);
});

test('Skills: a failing learner changes nothing about the run', async (t) => {
  const f = setup(t, { library: true, env: { FAKE_PIPELINE_FAIL: '1', FAKE_PIPELINE_SKILLS_FAIL: '1' } });
  const { runId } = await f.supervisor.start(f.project, f.chats[0], hostRun);
  assert.equal((await f.settled(runId)).status, 'failed');
  const state = await f.learned();
  assert.equal(state.lastLearn.ok, false);
  assert.match(state.lastLearn.error, /Forced skills failure/);
  assert.equal(fs.existsSync(path.join(f.pipelineDir(), 'requests', runId + '.error.json')), false);
  const view = await f.supervisor.inspect(f.chats[0], runId);
  assert.equal(view.status.status, 'failed'); assert.equal(view.launchError, null);
  assert.equal(f.learns().length, 1);
});

test('Skills: triggers during a cycle coalesce into one follow-up cycle', async (t) => {
  const f = setup(t, { library: true, chats: 3, env: { FAKE_PIPELINE_FAIL: '1', FAKE_PIPELINE_SKILLS_SLOW_MS: '3000' } });
  const first = await f.supervisor.start(f.project, f.chats[0], hostRun);
  await f.until(() => f.supervisor.skills(f.project.id).learning, 'first cycle starts');
  const later = [];
  for (const chat of f.chats.slice(1)) { const { runId } = await f.supervisor.start(f.project, chat, hostRun); later.push(runId); await f.settled(runId, chat); }
  await f.until(() => f.learns().length === 2 && !f.supervisor.skills(f.project.id).learning, 'follow-up cycle finishes');
  const [one, two] = f.learns();
  const dirs = (argv) => argv.flatMap((a, i) => argv[i - 1] === '--run-dir' ? [path.basename(a)] : []);
  assert.deepEqual(dirs(one), [first.runId]);
  assert.deepEqual(dirs(two), later);
});

test('Skills: close aborts and awaits a running learner cycle', async (t) => {
  const f = setup(t, { library: true, env: { FAKE_PIPELINE_FAIL: '1', FAKE_PIPELINE_SKILLS_SLOW_MS: '20000' } });
  const { runId } = await f.supervisor.start(f.project, f.chats[0], hostRun);
  await f.settled(runId);
  await f.until(() => f.supervisor.skills(f.project.id).learning, 'cycle starts');
  const started = Date.now();
  await f.supervisor.close();
  assert.ok(Date.now() - started < 10000, 'close must abort the learner, not wait for it');
  const state = f.supervisor.skills(f.project.id);
  assert.equal(state.learning, false);
  assert.equal(state.lastLearn.ok, false);
  assert.match(state.lastLearn.error, /cancelled/);
});

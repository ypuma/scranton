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

function setup(t, { library = false, env = {}, chats = 1, account = auth } = {}) {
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
  const supervisor = createPipelineSupervisor({ dataDir, env: runEnv, auth: account, agentsMd: true });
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
  assert.deepEqual(lines(envFile), [['SCRANTON_PIPELINE_KEY_PLANNER']]);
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

test('Skills learner diagnostics keep JSON types and hide complete overlapping values', async t => {
  const f = setup(t, { library: true, env: {
    FAKE_PIPELINE_FAIL: '1', TOKENIZERS_PARALLELISM: 'false', MAX_OUTPUT_TOKENS: '8192',
    HEADER_SECRET: 'opaque-start', USER_SECRET: 'start-end', RELATED_TOKEN: 'opaque-start-tail',
  } });
  const file = path.join(f.lib, 'library.json');
  const library = JSON.parse(fs.readFileSync(file, 'utf8'));
  library.gaps = [{ ok: false, value: 8192, nested: ['opaque-start-end', 'opaque-start-tail'], note: 'password=unsafe' }];
  fs.writeFileSync(file, JSON.stringify(library));
  const { runId } = await f.supervisor.start(f.project, f.chats[0], hostRun);
  await f.settled(runId);
  const { lastLearn } = await f.learned();
  assert.equal(lastLearn.ok, true);
  assert.deepEqual(lastLearn.result.gaps, [{ ok: false, value: 8192, nested: ['[REDACTED]', '[REDACTED]'], note: 'password=[REDACTED]' }]);
});

function customAccount() {
  const definition = { api: 'openai-completions', baseUrl: 'https://old.example.invalid/v1', models: [{ id: 'm' }] };
  const entry = { id: 'local', kind: 'api_key', status: 'signed_in', custom: true };
  const calls = [];
  return { definition, calls, auth: { listAccounts: () => [...auth.listAccounts(), entry],
    store: { read: () => ({ providers: { local: definition } }) },
    resolveAuth: async id => { calls.push(id); return { type: 'api_key', key: id + '-' + key }; }, close() {} } };
}
const custom = { provider: 'local', model: 'm' };

test('Skills: only the planner account is required for learning after local delivery', async t => {
  const { auth: account, calls } = customAccount();
  const f = setup(t, { library: true, account });
  const { runId } = await f.supervisor.start(f.project, f.chats[0], { ...hostRun, delivery: 'apply',
    models: { ...models, implementer: custom, reviewer: custom } });
  await f.settled(runId);
  await f.decide(runId);
  await f.settled(runId);
  account.listAccounts = auth.listAccounts;
  calls.length = 0;
  await f.decide(runId);
  assert.equal((await f.settled(runId)).status, 'succeeded');
  const { lastLearn } = await f.learned();
  assert.equal(lastLearn.ok, true, lastLearn.error);
  assert.deepEqual(calls, ['openai']);
  assert.equal(f.learns().length, 1);
});

for (const stage of ['plan', 'delivery']) test('a changed model endpoint at ' + stage + ' cannot use the saved route', async t => {
  const { auth: account, calls, definition } = customAccount();
  const f = setup(t, { library: true, account });
  const { runId } = await f.supervisor.start(f.project, f.chats[0], { ...hostRun, delivery: 'apply',
    models: { ...models, planner: custom } });
  await f.settled(runId);
  if (stage === 'delivery') {
    await f.decide(runId);
    await f.settled(runId);
  }
  const original = definition.baseUrl;
  definition.baseUrl = 'https://new.example.invalid/v1';
  calls.length = 0;
  if (stage === 'plan') {
    await assert.rejects(f.decide(runId), /changed.*approval was not recorded/i);
    assert.deepEqual(calls, []);
    assert.equal((await f.settled(runId)).status, 'awaiting_approval');
    definition.baseUrl = original;
    await f.decide(runId);
    assert.equal((await f.settled(runId)).status, 'awaiting_approval');
  } else {
    await f.decide(runId);
    assert.equal((await f.settled(runId)).status, 'succeeded');
    const { lastLearn } = await f.learned();
    assert.equal(lastLearn.ok, false);
    assert.match(lastLearn.error, /changed/i);
    assert.deepEqual(calls, []);
    assert.equal(f.learns().length, 0);
  }
});

test('Skills: signing out at delivery skips learning and the local decision succeeds', async t => {
  const account = { ...auth };
  const f = setup(t, { library: true, account });
  const { runId } = await f.supervisor.start(f.project, f.chats[0], { ...hostRun, delivery: 'apply' });
  assert.equal((await f.settled(runId)).status, 'awaiting_approval');
  await f.decide(runId);
  assert.equal((await f.settled(runId)).status, 'awaiting_approval');
  account.listAccounts = () => [];
  await f.decide(runId);
  assert.equal((await f.settled(runId)).status, 'succeeded');
  const { lastLearn } = await f.learned();
  assert.equal(lastLearn.ok, false);
  assert.match(lastLearn.error, /sign in/i);
  assert.equal(f.learns().length, 0);
});

for (const cut of ['receipt', 'status', 'append', 'disabled', 'switch off', 'observe']) test('post-exit recording handles ' + cut + ' without calling the learner', async t => {
  const python = path.resolve('.scratch/pipeline/venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  if (!fs.existsSync(python) || !fs.existsSync('engine/src/scranton_pipeline/__main__.py')) return t.skip('Development engine not available');
  // Replace only the model clients with scripted fixtures, and terminate the
  // Python owner. Forbid any real-calls invocation in the test wrapper.
  const wrapper = String.raw`
import os, sys
from pathlib import Path
from scranton_pipeline import observability, report, runner
from scranton_pipeline.cli import main
from scranton_pipeline.demo import fixture
from scranton_pipeline.skills import experience
root = Path(os.environ["TMPDIR"])
with (root / "actions").open("a") as out:
    print(sys.argv[1], "--finish-only" in sys.argv, any(k.startswith("SCRANTON_PIPELINE_KEY_") for k in os.environ), file=out)
if sys.argv[1] == "skills" or "--real-calls" in sys.argv:
    raise SystemExit(73)
# Keep the operator's endpoint in the durable config. Fake the transport
# at construction so resume still verifies the actual saved route.
gateway = runner.model_gateway
def scripted(path, cfg, *args):
    fake = fixture.config(root, sandbox="host")
    return gateway(path, cfg.model_copy(update={"models": fake.models}), *args)
runner.model_gateway = scripted
if sys.argv[1] == "run":
    original = runner.start
    fixture.materialize(root)
    def start(**kw):
        cfg = kw["cfg"]
        fake = fixture.config(root, sandbox="host")
        kw["cfg"] = cfg.model_copy(update={"checks": fake.checks,
                                             "allow_no_checks": False, "conversation": True})
        kw["source"] = root / "demo-source"
        return original(**kw)
    runner.start = start
if sys.argv[1] == "resume" and "--finish-only" not in sys.argv:
    publish, write, append = observability.write_status, report.write_bytes_atomic, experience.ingest
    def status(path, current):
        publish(path, current)
        if "${cut}" == "status" and current.status == "succeeded":
            os._exit(73)
    def save(path, *args, **kwargs):
        write(path, *args, **kwargs)
        if "${cut}" == "receipt" and path.name == "final-status.json":
            os._exit(73)
    def record(*args, **kwargs):
        result = append(*args, **kwargs)
        if "${cut}" == "append":
            os._exit(73)
        return result
    observability.write_status, report.write_bytes_atomic, experience.ingest = status, save, record
raise SystemExit(main())
`;
  const f = setup(t, { library: true, env: { SCRANTON_PIPELINE_COMMAND: JSON.stringify([python, '-c', wrapper]) } });
  const chat = f.chats[0];
  const disable = (mode = 'off') => fs.writeFileSync(path.join(f.lib, 'library.json'),
    JSON.stringify({ schema: 1, revision: 2, settings: { mode }, skills: [] }));
  if (cut === 'disabled') disable();
  if (cut === 'observe') disable('observe');
  const { runId } = await f.supervisor.start(f.project, chat, { ...hostRun, grounding: 'observe' });
  assert.equal((await f.settled(runId)).status, 'awaiting_approval');
  if (cut === 'switch off') disable();
  await f.decide(runId);
  await f.until(() => !f.supervisor.owns(chat), 'completion');
  await (await f.supervisor.learning(f.project.id))?.done;
  const actions = fs.readFileSync(path.join(f.dir, 'tmp', 'actions'), 'utf8').trim().split(/\r?\n/);
  const view = await f.supervisor.inspect(chat, runId);
  const disabled = cut === 'disabled' || cut === 'switch off';
  assert.deepEqual(actions.filter(x => x.startsWith('skills ')), [], JSON.stringify(actions));
  assert.deepEqual(actions.filter(x => x.startsWith('resume True')), disabled || cut === 'observe' ? [] : ['resume True False']);
  assert.equal(view.status.status, 'succeeded', JSON.stringify(view.status.failure));
  assert.equal(view.launchError, null);
  assert.equal(view.events.filter(e => e.type === 'run_finished').length, 1);
  assert.equal(view.events.filter(e => e.type === 'skills_updated').length, disabled ? 0 : 1);
  assert.deepEqual(lines(path.join(f.lib, 'experience.jsonl')).map(r => r.run_id), disabled ? [] : [runId]);
});

for (const removed of ['latest', 'earlier', 'all']) test('Skills: pending work survives the removal of ' + removed + ' queued chats', async t => {
  // Hold the first learner at the planner read so the next two jobs are queued together.
  const gate = Promise.withResolvers();
  let requests = 0;
  const account = { ...auth, async resolveAuth() {
    if (++requests === 2) await gate.promise;
    return { type: 'api_key', key };
  } };
  const f = setup(t, { library: true, chats: 3, env: { FAKE_PIPELINE_FAIL: '1' }, account });
  const queued = [];
  try {
    await f.supervisor.start(f.project, f.chats[0], hostRun);
    await f.until(() => requests === 2, 'first planner read');
    for (const chat of f.chats.slice(1)) {
      const { runId } = await f.supervisor.start(f.project, chat, hostRun);
      await f.settled(runId, chat);
      queued.push({ chat, runId });
    }
    for (const [i, { chat }] of queued.entries()) {
      if (removed === 'all' || removed === (i ? 'latest' : 'earlier')) {
        fs.renameSync(f.pipelineDir(chat), path.join(f.dir, 'removed-' + i));
      }
    }
  } finally { gate.resolve(); }
  const { lastLearn } = await f.learned();
  assert.equal(lastLearn.ok, true, lastLearn.error);
  const commands = f.learns();
  assert.equal(commands.length, removed === 'all' ? 1 : 2);
  assert.equal(requests, removed === 'all' ? 4 : 5);
  if (removed === 'all') return;
  const { chat, runId } = queued[removed === 'latest' ? 0 : 1];
  const command = commands[1];
  assert.deepEqual(command.flatMap((arg, i) => command[i - 1] === '--run-dir' ? [arg] : []),
    [path.join(f.pipelineDir(chat), 'runs', runId)]);
  assert.equal(command[command.indexOf('--config') + 1], path.join(f.pipelineDir(chat), 'requests', runId + '.json'));
});

test('Skills: stopping a learner waiting for a credential never waits for sign-in or launches the learner later', async t => {
  const gate = Promise.withResolvers();
  let requests = 0;
  const account = { ...auth, async resolveAuth() {
    if (++requests === 2) await gate.promise;
    return { type: 'api_key', key };
  } };
  const f = setup(t, { library: true, env: { FAKE_PIPELINE_FAIL: '1' }, account });
  let stopped = false;
  try {
    await f.supervisor.start(f.project, f.chats[0], hostRun);
    await f.until(() => requests === 2, 'planner credential read');
    const cancel = f.supervisor.cancelLearning(f.project.id);
    stopped = await Promise.race([cancel.then(() => true), sleep(200, false)]);
  } finally { gate.resolve(); }
  await f.supervisor.cancelLearning(f.project.id);
  assert.equal(stopped, true);
  assert.equal(f.supervisor.skills(f.project.id).learning, false);
  assert.equal(f.learns().length, 0);
});

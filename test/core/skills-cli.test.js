import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';
import { createProjectRegistry } from '../../src/core/projects.js';
import { runCli } from '../../src/core/cli.js';

const FAKE = JSON.stringify([process.execPath, path.resolve('tools/fake-pipeline.js')]);

function setup(t) {
  const dir = tempDir(t, 'skills-cli-'), ws = path.join(dir, 'ws'), data = path.join(dir, 'data'), calls = path.join(dir, 'calls.jsonl');
  fs.mkdirSync(ws);
  const registry = createProjectRegistry({ dataDir: data });
  const project = registry.addProject({ name: 'calc', workspace: ws });
  const lib = path.join(data, 'projects', project.id, 'skills');
  const env = { PATH: process.env.PATH, SCRANTON_PIPELINE_COMMAND: FAKE, FAKE_PIPELINE_INVOCATIONS: calls,
    SCRANTON_CREDENTIALS_DIR: process.env.SCRANTON_CREDENTIALS_DIR, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  async function cli(args, extra = {}) {
    const io = { out: '', err: '' };
    const code = await runCli(['skills', ...args], { cwd: dir, env: { ...env, ...extra }, stdout: { write: (s) => { io.out += s; } }, stderr: { write: (s) => { io.err += s; } } });
    return { code, ...io };
  }
  const engine = () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse).filter((a) => a[0] === 'skills') : [];
  return { dir, data, project, lib, cli, engine, calls };
}

test('skills CLI validates actions, flags and the project before calling the engine', async (t) => {
  const f = setup(t), p = ['--data', f.data, '--project'];
  for (const [args, pattern] of [
    [[], /skills requires status\|on\|off/], [['bogus', ...p, f.project.id], /skills requires/], [['status', '--data', f.data], /skills requires/],
    [['status', 'extra', ...p, f.project.id], /skills requires/], [['status', ...p, 'nope'], /Unknown project: nope/],
    [['approve', ...p, f.project.id], /needs --id SKILL/], [['status', ...p, f.project.id, '--id', 'x'], /--id is not valid for skills status/],
    [['on', ...p, f.project.id, '--mode', 'off'], /--mode must be one of: auto, propose, observe/], [['off', ...p, f.project.id, '--mode', 'auto'], /--mode is not valid/],
    [['journal', ...p, f.project.id, '--limit', '0'], /--limit must be an integer of at least 1/], [['rollback', ...p, f.project.id, '--to=-1'], /--to must be an integer of at least 0/], [['rollback', ...p, f.project.id, '--to', '1.5'], /--to must be an integer/],
    [['rollback', ...p, f.project.id, '--limit', '2'], /--limit is not valid/], [['status', ...p, f.project.id, '--nope'], /Unknown option/],
    [['journal', ...p, f.project.id], /Skill learning is not on for project .*only records run outcomes.*scranton skills on --project/],
    [['rollback', ...p, f.project.id], /Skill learning is not on/], [['lock', ...p, f.project.id, '--id', 'a-skill'], /Skill learning is not on/],
  ]) {
    const r = await f.cli(args);
    assert.equal(r.code, 2, `${args.join(' ')}: ${r.err}`);
    assert.match(r.err, pattern);
  }
  assert.deepEqual(f.engine(), []);
  assert.equal(fs.existsSync(f.lib), false, 'refused actions never create the library');
});

test('skills CLI passes exact argv to the engine for every action and prints JSON or a summary', async (t) => {
  const f = setup(t), p = ['--project', f.project.id];
  const off = await f.cli(['status', ...p], { SCRANTON_DATA: f.data });
  assert.equal(off.code, 0, off.err);
  assert.match(off.out, /^Skills for calc .*: recording run outcomes, 0 recorded runs; learning is off\n/);
  const on = await f.cli(['on', ...p, '--data', f.data, '--json']);
  assert.equal(on.code, 0, on.err);
  const value = JSON.parse(on.out);
  assert.equal(value.mode, 'auto'); assert.equal(value.enabled, true); assert.equal(value.library, f.lib);
  assert.equal(fs.existsSync(path.join(f.lib, 'library.json')), true);
  // A fixture library with evidence and gaps for the summary.
  const lib = JSON.parse(fs.readFileSync(path.join(f.lib, 'library.json')));
  lib.experience = 12;
  lib.skills = [
    { id: 'cite-before-edit', status: 'active', situation: 'plan.start', signal: 'violation:unseen_target', locked: true, evidence: { treatment: { n: 10, clean: 8, ok: 8 }, control: { n: 9, clean: 4, ok: 5 }, p_better: 0.970412 } },
    { id: 'old-skill', status: 'retired', situation: 'plan.start', signal: 'fail:x', evidence: {} },
    { id: 'new-trial', status: 'trial', situation: 'implement.start', signal: 'next:implement.repair', evidence: {} },
    { id: 'one-arm', status: 'active', situation: 'review.start', signal: 'violation:unknown_citation', evidence: { treatment: { n: 6, clean: 6, ok: 6 }, control: { n: 0, clean: 0, ok: 0 }, p_better: 0.875 } },
  ];
  lib.gaps = [{ kind: 'create', situation: 'review.start', signal: 'fail:tests', runs: 5, hits: 3, rate: 0.6 }];
  lib.journal = [{ ts: '2026-11-29T10:00:00+00:00', revision: 2, action: 'configure', by: 'human', mode: 'auto', from: 'off' }];
  fs.writeFileSync(path.join(f.lib, 'library.json'), JSON.stringify(lib));
  const status = await f.cli(['status', ...p, '--data', f.data]);
  assert.equal(status.code, 0, status.err);
  assert.equal(status.out, [
    `Skills for calc (${f.project.id}): mode auto, revision 1, 12 recorded runs`,
    '  proposed 0, trial 1, active 2, retired 1',
    '  cite-before-edit [active, locked] plan.start / violation:unseen_target: clean 8/10 vs 4/9, P=0.97',
    '  new-trial [trial] implement.start / next:implement.repair: no evidence yet',
    '  one-arm [active] review.start / violation:unknown_citation: clean 6/6 vs 0/0, no comparison yet',
    'Open gaps:',
    '  create review.start / fail:tests: 3 of 5 runs',
  ].join('\n') + '\n');
  const journal = await f.cli(['journal', ...p, '--data', f.data, '--limit', '5']);
  assert.equal(journal.out, 'r2 2026-11-29T10:00:00+00:00 configure by human mode=auto from=off\n');
  const learn = await f.cli(['learn', ...p, '--data', f.data]);
  assert.match(learn.out, /^Learning cycle: mode auto, revision 1, 0 runs ingested\n  promoted: none; retired: none; open gaps: 1\n  No new proposal: no learner model\n$/);
  for (const args of [['approve', '--id', 'new-trial'], ['reject', '--id', 'new-trial'], ['disable', '--id', 'cite-before-edit'], ['lock', '--id', 'cite-before-edit'], ['unlock', '--id', 'cite-before-edit'],
    ['rollback'], ['rollback', '--to', '0'], ['journal'], ['on', '--mode', 'observe'], ['off'], ['status']]) {
    const r = await f.cli([args[0], ...p, '--data', f.data, '--json', ...args.slice(1)]);
    assert.equal(r.code, 0, `${args.join(' ')}: ${r.err}`);
    assert.equal(typeof JSON.parse(r.out), 'object');
  }
  const L = ['--library', f.lib];
  assert.deepEqual(f.engine(), [
    ['skills', 'status', ...L], ['skills', 'configure', ...L, '--mode', 'auto'], ['skills', 'status', ...L], ['skills', 'journal', ...L, '--limit', '5'], ['skills', 'learn', ...L],
    ['skills', 'approve', ...L, '--id', 'new-trial'], ['skills', 'reject', ...L, '--id', 'new-trial'], ['skills', 'disable', ...L, '--id', 'cite-before-edit'],
    ['skills', 'lock', ...L, '--id', 'cite-before-edit'], ['skills', 'unlock', ...L, '--id', 'cite-before-edit'],
    ['skills', 'rollback', ...L], ['skills', 'rollback', ...L, '--to', '0'], ['skills', 'journal', ...L],
    ['skills', 'configure', ...L, '--mode', 'observe'], ['skills', 'configure', ...L, '--mode', 'off'], ['skills', 'status', ...L],
  ]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.lib, 'library.json'))).settings.mode, 'off');
});

test('skills CLI: status and learn while recording create nothing; off creates the library with mode off', async (t) => {
  const f = setup(t), p = ['--data', f.data, '--project', f.project.id];
  fs.mkdirSync(f.lib, { recursive: true });
  fs.writeFileSync(path.join(f.lib, 'experience.jsonl'), '{"schema":1}\n{"schema":1}\n');
  const status = await f.cli(['status', ...p]);
  assert.equal(status.code, 0, status.err);
  assert.equal(status.out, [
    `Skills for calc (${f.project.id}): recording run outcomes, 2 recorded runs; learning is off`, 'Open gaps: none',
    `Turn learning on: scranton skills on --project ${f.project.id}`, `Stop recording: scranton skills off --project ${f.project.id}`,
  ].join('\n') + '\n');
  const json = JSON.parse((await f.cli(['status', ...p, '--json'])).out);
  assert.equal(json.experience, 2); assert.equal(json.library, f.lib); assert.equal(json.enabled, false); assert.equal(json.recording, true);
  const learn = await f.cli(['learn', ...p]);
  assert.equal(learn.code, 0, learn.err); assert.match(learn.out, /^Learning cycle: recording only, revision 0/);
  assert.equal(fs.existsSync(path.join(f.lib, 'library.json')), false);
  const off = await f.cli(['off', ...p]);
  assert.equal(off.code, 0, off.err); assert.match(off.out, /: off, nothing is recorded or shown, revision 1, 2 recorded runs\n/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.lib, 'library.json'))).settings.mode, 'off');
  const L = ['--library', f.lib];
  assert.deepEqual(f.engine(), [['skills', 'status', ...L], ['skills', 'status', ...L], ['skills', 'learn', ...L], ['skills', 'configure', ...L, '--mode', 'off']]);
  const failed = await f.cli(['on', ...p], { FAKE_PIPELINE_SKILLS_FAIL: '1' });
  assert.equal(failed.code, 2); assert.equal(failed.err, 'scranton: Skill on failed: Forced skills failure\n');
  const missing = await f.cli(['status', ...p], { SCRANTON_PIPELINE_COMMAND: JSON.stringify([process.execPath, path.join(f.dir, 'missing-engine.js')]) });
  assert.equal(missing.code, 1); assert.match(missing.err, /^scranton: Pipeline engine is not available: /);
});

test('help lists the skills commands', async (t) => {
  const f = setup(t);
  let out = '';
  assert.equal(await runCli(['help', 'skills'], { cwd: f.dir, env: {}, stdout: { write: (s) => { out += s; } }, stderr: { write() {} } }), 0);
  for (const action of ['status|on|off|learn', 'journal', 'rollback', 'approve|reject|disable|lock|unlock']) assert.ok(out.includes(action), action);
});

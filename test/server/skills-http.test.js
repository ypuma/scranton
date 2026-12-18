import '../core/isolation-test-root.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createProjectRegistry } from '../../src/core/projects.js';
import { createPipelineSupervisor } from '../../src/core/pipeline-supervisor.js';
import { startVisualizerServer } from '../../src/server/visualizer-server.js';

const FAKE = JSON.stringify([process.execPath, path.resolve('tools/fake-pipeline.js')]);

async function setup(t, overrides = {}) {
  const base = path.resolve('.scratch/skills-node/http'); fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'http-')), invocations = path.join(dir, 'invocations.jsonl');
  const changes = { SCRANTON_PIPELINE_COMMAND: FAKE, FAKE_PIPELINE_INVOCATIONS: invocations, FAKE_PIPELINE_SKILLS_FAIL: '0', TEMP: path.join(dir, 'tmp'), TMP: path.join(dir, 'tmp'), TMPDIR: path.join(dir, 'tmp'), ...overrides };
  fs.mkdirSync(changes.TEMP);
  const previous = Object.fromEntries(Object.keys(changes).map((k) => [k, process.env[k]])); Object.assign(process.env, changes);
  const dataDir = path.join(dir, 'data'), workspace = path.join(dir, 'source'); fs.mkdirSync(workspace);
  const registry = createProjectRegistry({ dataDir }), project = registry.addProject({ name: 'Skills', workspace });
  const server = await startVisualizerServer({ dataDir, publicDir: dir, port: 0, control: { auth: { listAccounts: () => [], close() {} } } });
  t.after(async () => { await server.close(); for (const [k, v] of Object.entries(previous)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } fs.rmSync(dir, { recursive: true, force: true }); });
  const route = `/api/projects/${project.id}/skills`, lib = path.join(dataDir, 'projects', project.id, 'skills');
  async function req(url, body, headers = { 'X-Scranton-Client': '1' }) {
    const r = await fetch(server.url + url, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    try { return { code: r.status, value: JSON.parse(text) }; } catch { return { code: r.status, value: text }; }
  }
  const engine = () => fs.existsSync(invocations) ? fs.readFileSync(invocations, 'utf8').trim().split('\n').map(JSON.parse).filter((a) => a[0] === 'skills') : [];
  return { dir, project, route, lib, req, engine };
}

test('Skills HTTP: without a library GET reports the recording state and creates nothing; off creates the library', async (t) => {
  const f = await setup(t);
  const r = await f.req(f.route);
  assert.equal(r.code, 200, JSON.stringify(r.value));
  assert.deepEqual(Object.keys(r.value), ['library', 'enabled', 'recording', 'learning', 'lastLearn', 'status']);
  assert.equal(r.value.enabled, false); assert.equal(r.value.recording, true);
  assert.equal(r.value.status.experience, 0); assert.deepEqual(r.value.status.gaps, []);
  assert.equal(fs.existsSync(f.lib), false);
  // Every action that needs library.json is refused before the engine runs.
  for (const body of [{ action: 'rollback' }, { action: 'approve', id: 'some-skill' }, { action: 'lock', id: 'some-skill' }]) {
    const refused = await f.req(f.route, body);
    assert.equal(refused.code, 409, JSON.stringify(body));
    assert.match(refused.value.error, /not on/);
  }
  assert.equal((await f.req(`${f.route}/journal`)).code, 409);
  // learn is deterministic and reports gaps while recording; it does not switch learning on.
  const learn = await f.req(f.route, { action: 'learn' });
  assert.equal(learn.code, 200, JSON.stringify(learn.value));
  assert.equal(learn.value.recording, true);
  assert.equal(fs.existsSync(path.join(f.lib, 'library.json')), false);
  // off must create library.json with mode off, or the project would keep recording.
  const off = await f.req(f.route, { action: 'off' });
  assert.equal(off.code, 200, JSON.stringify(off.value));
  assert.equal(off.value.enabled, true); assert.equal(off.value.recording, false); assert.equal(off.value.mode, 'off');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.lib, 'library.json'))).settings.mode, 'off');
  const L = ['--library', f.lib];
  assert.deepEqual(f.engine(), [['skills', 'status', ...L], ['skills', 'learn', ...L], ['skills', 'configure', ...L, '--mode', 'off']]);
});

test('Skills HTTP: every route maps to the exact engine argv and returns its document', async (t) => {
  const f = await setup(t);
  const on = await f.req(f.route, { action: 'on', mode: 'propose' });
  assert.equal(on.code, 200, JSON.stringify(on.value));
  assert.equal(on.value.mode, 'propose'); assert.equal(on.value.enabled, true); assert.equal(on.value.library, f.lib);
  const file = path.join(f.lib, 'library.json'), lib = JSON.parse(fs.readFileSync(file));
  lib.skills = [{ id: 'new-trial', status: 'proposed', situation: 'plan.start', signal: 'violation:unseen_target', evidence: {} }];
  lib.journal = [{ ts: '2026-11-29T10:00:00+00:00', revision: 2, action: 'configure', by: 'human', mode: 'propose' }];
  fs.writeFileSync(file, JSON.stringify(lib));
  const status = await f.req(f.route);
  assert.equal(status.code, 200);
  assert.deepEqual(Object.keys(status.value), ['library', 'enabled', 'recording', 'learning', 'lastLearn', 'status']);
  assert.equal(status.value.enabled, true); assert.equal(status.value.recording, false); assert.equal(status.value.learning, false); assert.equal(status.value.lastLearn, null);
  assert.equal(status.value.status.mode, 'propose'); assert.equal(status.value.status.skills[0].id, 'new-trial');
  assert.equal((await f.req(`${f.route}/journal`)).value.journal.length, 1);
  assert.equal((await f.req(`${f.route}/journal?limit=5`)).code, 200);
  assert.equal((await f.req(`${f.route}/journal?limit=200`)).code, 200);
  const learn = await f.req(f.route, { action: 'learn' });
  assert.equal(learn.code, 200); assert.equal(learn.value.skipped, 'no learner model'); assert.equal(learn.value.enabled, true);
  for (const body of [{ action: 'approve', id: 'new-trial' }, { action: 'lock', id: 'new-trial' }, { action: 'unlock', id: 'new-trial' }, { action: 'disable', id: 'new-trial' }, { action: 'reject', id: 'new-trial' },
    { action: 'rollback' }, { action: 'rollback', to: 0 }, { action: 'on' }, { action: 'off' }]) {
    const r = await f.req(f.route, body);
    assert.equal(r.code, 200, `${JSON.stringify(body)}: ${JSON.stringify(r.value)}`);
    assert.equal(r.value.library, f.lib);
  }
  assert.equal(JSON.parse(fs.readFileSync(file)).settings.mode, 'off');
  const L = ['--library', f.lib];
  assert.deepEqual(f.engine(), [
    ['skills', 'configure', ...L, '--mode', 'propose'], ['skills', 'status', ...L], ['skills', 'journal', ...L, '--limit', '50'], ['skills', 'journal', ...L, '--limit', '5'], ['skills', 'journal', ...L, '--limit', '200'],
    ['skills', 'learn', ...L], ['skills', 'approve', ...L, '--id', 'new-trial'], ['skills', 'lock', ...L, '--id', 'new-trial'], ['skills', 'unlock', ...L, '--id', 'new-trial'],
    ['skills', 'disable', ...L, '--id', 'new-trial'], ['skills', 'reject', ...L, '--id', 'new-trial'], ['skills', 'rollback', ...L], ['skills', 'rollback', ...L, '--to', '0'],
    ['skills', 'configure', ...L, '--mode', 'auto'], ['skills', 'configure', ...L, '--mode', 'off'],
  ]);
});

test('Skills HTTP: invalid bodies and queries are 400, unknown projects 404, engine errors 400 and 503', async (t) => {
  const f = await setup(t);
  assert.equal((await f.req(f.route, { action: 'on' })).code, 200);
  const before = f.engine().length;
  for (const body of [{ action: 'on', command: 'x' }, { action: 'bogus' }, {}, { action: 'status' }, { action: 'journal' }, { action: 'approve' }, { action: 'approve', id: '-x' }, { action: 'approve', id: 7 },
    { action: 'learn', id: 'a-skill' }, { action: 'on', mode: 'off' }, { action: 'on', mode: 3 }, { action: 'off', mode: 'auto' }, { action: 'rollback', to: -1 }, { action: 'rollback', to: 1.5 }, { action: 'rollback', to: '1' }, { action: 'on', to: 1 }]) {
    const r = await f.req(f.route, body);
    assert.equal(r.code, 400, `${JSON.stringify(body)}: ${JSON.stringify(r.value)}`);
  }
  for (const query of ['?limit=0', '?limit=201', '?limit=abc', '?limit=1&limit=2', '?other=1']) assert.equal((await f.req(`${f.route}/journal${query}`)).code, 400, query);
  assert.equal((await f.req(`${f.route}?limit=5`)).code, 400);
  assert.equal(f.engine().length, before, 'refused requests never reach the engine');
  assert.equal((await f.req('/api/projects/missing/skills')).code, 404);
  assert.equal((await f.req('/api/projects/missing/skills', { action: 'on' })).code, 404);
  assert.equal((await f.req(`${f.route}/other`)).code, 404);
  const unknown = await f.req(f.route, { action: 'approve', id: 'missing-skill' });
  assert.equal(unknown.code, 400); assert.equal(unknown.value.error, 'Unknown skill');
  process.env.FAKE_PIPELINE_SKILLS_FAIL = '1';
  const invalid = await f.req(f.route);
  assert.equal(invalid.code, 400); assert.equal(invalid.value.error, 'Forced skills failure');
  process.env.FAKE_PIPELINE_SKILLS_FAIL = '0';
  process.env.SCRANTON_PIPELINE_COMMAND = JSON.stringify([process.execPath, path.join(f.dir, 'missing-engine.js')]);
  for (const r of [await f.req(f.route), await f.req(f.route, { action: 'learn' }), await f.req(`${f.route}/journal`)]) {
    assert.equal(r.code, 503); assert.match(r.value.error, /Pipeline engine is not available/);
  }
});

test('Skills HTTP: requests without the client header are refused like the Dreaming routes', async (t) => {
  const f = await setup(t);
  for (const [url, body] of [[f.route], [`${f.route}/journal`], [f.route, { action: 'on' }]]) {
    for (const headers of [{}, { 'X-Scranton-Client': '' }, { 'X-Scranton-Client': '1', Origin: 'https://foreign.test' }]) {
      assert.equal((await f.req(url, body, headers)).code, 403, `${url} ${JSON.stringify(headers)}`);
    }
  }
  assert.equal((await f.req(f.route, { action: 'on' }, { 'X-Scranton-Client': '1', 'Content-Type': 'text/plain' })).code, 415);
  assert.deepEqual(f.engine(), []);
  assert.equal(fs.existsSync(f.lib), false);
});

test('Skills: engine commands are refused once the supervisor is closing', async (t) => {
  const base = path.resolve('.scratch/skills-node/http'); fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'close-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const supervisor = createPipelineSupervisor({ dataDir: path.join(dir, 'data'), env: { ...process.env, SCRANTON_PIPELINE_COMMAND: FAKE }, agentsMd: true });
  await supervisor.close();
  await assert.rejects(supervisor.skillsCommand(['status', '--library', path.join(dir, 'lib')]), { status: 409, message: 'Server is closing' });
});

const match = value => ({ 'X-Scranton-Client': '1', 'If-Match': value });

test('Skills decisions use the reviewed revision, including an empty library at revision zero', async t => {
  const f = await setup(t);
  const initial = await f.req(f.route, { action: 'on', mode: 'observe' }, match('"skills-0"'));
  assert.equal(initial.code, 200);
  assert.deepEqual(f.engine().at(-1).slice(-2), ['--expected-revision', '0']);
  const before = fs.readFileSync(path.join(f.lib, 'library.json'), 'utf8');
  for (const body of [{ action: 'on' }, { action: 'disable', id: 'existing' }, { action: 'rollback', to: 0 }, { action: 'off' }]) {
    const stale = await f.req(f.route, body, match('"skills-0"'));
    assert.equal(stale.code, 412, JSON.stringify(stale.value));
    assert.match(stale.value.error, /changed/i);
  }
  assert.equal(fs.readFileSync(path.join(f.lib, 'library.json'), 'utf8'), before);
  const off = await f.req(f.route, { action: 'off' }, match('"skills-1"'));
  assert.equal(off.code, 200);
  assert.equal(off.value.mode, 'off');
  assert.equal(off.value.revision, 2);
});

test('malformed Skills preconditions never become unconditional writes or start the engine', async t => {
  const f = await setup(t);
  for (const invalid of ['*', '', 'skills-1', '"1"', '"skills--1"', '"skills-03"', '"skills-9007199254740992"', '"skills-1", "skills-2"']) {
    assert.equal((await f.req(f.route, { action: 'on' }, match(invalid))).code, 400, invalid);
  }
  assert.equal((await f.req(f.route, { action: 'learn' }, match('"skills-1"'))).code, 400);
  assert.equal(f.engine().length, 0);
});

test('a late configuration process cannot recreate a removed project', async t => {
  const f = await setup(t, { FAKE_PIPELINE_CONFIGURE_MS: '550' });
  const deciding = f.req(f.route, { action: 'on' }, match('"skills-0"'));
  for (let n = 0; n < 300 && !f.engine().length; n++) await sleep(10);
  assert.equal(f.engine().at(-1)?.[1], 'configure');
  const removal = f.req('/api/projects/remove', { id: f.project.id, deleteHistory: true });
  await sleep(50);
  const late = await f.req(f.route, { action: 'on' });
  assert.ok([404, 409].includes(late.code));
  assert.equal((await removal).code, 200);
  assert.equal((await deciding).code, 200);
  assert.equal(fs.existsSync(path.dirname(f.lib)), false);
  assert.equal(f.engine().length, 1);
});

test('Skills status is consistent if learning is enabled while the first read is starting', async t => {
  const f = await setup(t, { FAKE_PIPELINE_SKILLS_STATUS_MS: '300' });
  const result = f.req(f.route);
  for (let n = 0; n < 300 && !f.engine().length; n++) await sleep(10);
  assert.equal(f.engine().at(-1)?.[1], 'status');
  fs.mkdirSync(f.lib, { recursive: true });
  fs.writeFileSync(path.join(f.lib, 'library.json'), JSON.stringify({ schema: 1, revision: 1, settings: { mode: 'observe' }, skills: [] }));
  const r = await result;
  assert.equal(r.code, 200);
  assert.equal(r.value.status.mode, 'observe');
  assert.equal(r.value.status.revision, 1);
  assert.equal(r.value.enabled, true);
  assert.equal(r.value.recording, false);
});

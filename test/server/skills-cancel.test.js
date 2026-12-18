import '../core/isolation-test-root.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createProjectRegistry } from '../../src/core/projects.js';
import { startVisualizerServer } from '../../src/server/visualizer-server.js';

const models = Object.fromEntries(['planner', 'implementer', 'reviewer'].map((r) => [r, { provider: 'openai', model: 'gpt-4o' }]));
const auth = { listAccounts: () => [{ id: 'openai', label: 'OpenAI', kind: 'api_key', status: 'signed_in' }], resolveAuth: async () => ({ type: 'api_key', key: 'test-skills-cancel-key-41c9' }), close() {} };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// A server whose project learns (library.json, mode auto) and whose fake learner sleeps, then writes to its library.
async function setup(t, env) {
  const base = path.resolve('.scratch/skills-node/cancel'); fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'http-')), pidFile = path.join(dir, 'learner.pid');
  const changes = { SCRANTON_PIPELINE_COMMAND: JSON.stringify([process.execPath, path.resolve('tools/fake-pipeline.js')]), SCRANTON_PIPELINE_WORKSPACE_ROOT: path.join(dir, 'workspaces'),
    FAKE_PIPELINE_FAIL: '1', FAKE_PIPELINE_SLOW_MS: '0', FAKE_PIPELINE_SKILLS_PID_FILE: pidFile, TEMP: path.join(dir, 'tmp'), TMP: path.join(dir, 'tmp'), TMPDIR: path.join(dir, 'tmp'), ...env };
  fs.mkdirSync(changes.TEMP);
  const previous = Object.fromEntries(Object.keys(changes).map((k) => [k, process.env[k]])); Object.assign(process.env, changes);
  const dataDir = path.join(dir, 'data'), workspace = path.join(dir, 'source'); fs.mkdirSync(workspace);
  const registry = createProjectRegistry({ dataDir }), project = registry.addProject({ name: 'Cancel', workspace });
  const chat = registry.createChat(project.id, { engine: 'pipeline' });
  const lib = path.join(dataDir, 'projects', project.id, 'skills');
  fs.mkdirSync(lib, { recursive: true });
  fs.writeFileSync(path.join(lib, 'library.json'), JSON.stringify({ schema: 1, revision: 1, settings: { mode: 'auto' }, skills: [] }));
  const server = await startVisualizerServer({ dataDir, publicDir: dir, port: 0, control: { auth } });
  t.after(async () => {
    const pid = Number(fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8') : 0);
    await server.close();
    if (pid && alive(pid)) { try { process.kill(process.platform === 'win32' ? pid : -pid, 'SIGKILL'); } catch {} }
    for (const [k, v] of Object.entries(previous)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function req(url, body, headers = {}) {
    const r = await fetch(server.url + url, { method: body === undefined ? 'GET' : 'POST', headers: { 'X-Scranton-Client': '1', 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    try { return { code: r.status, value: JSON.parse(text) }; } catch { return { code: r.status, value: text }; }
  }
  const route = `/api/projects/${project.id}/skills`;
  // A failed real run starts one learner cycle; return once the learner process is running.
  async function learning() {
    const r = await req(`/api/projects/${project.id}/chats/${chat.id}/pipeline/runs`, { task: 'Cancel fixture', models, sandbox: { mode: 'host', trustHost: true }, delivery: 'patch' });
    assert.equal(r.code, 202, JSON.stringify(r.value));
    const deadline = Date.now() + 20000;
    let pid = 0;
    while (Date.now() < deadline) {
      pid = Number(fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8') : 0);
      if (pid && (await req(route)).value.learning) return pid;
      await sleep(25);
    }
    assert.fail('the learner cycle did not start');
  }
  return { dataDir, project, lib, route, req, learning };
}

test('Removing a project stops its running learner first; the learner does not recreate the skill library', async (t) => {
  const f = await setup(t, { FAKE_PIPELINE_SKILLS_SLOW_MS: '1500', FAKE_PIPELINE_SKILLS_WRITE: '1' });
  const pid = await f.learning();
  const removed = await f.req('/api/projects/remove', { id: f.project.id, deleteHistory: true });
  assert.equal(removed.code, 200, JSON.stringify(removed.value));
  assert.equal(alive(pid), false, 'the learner is gone when the removal answers');
  assert.equal(fs.existsSync(path.join(f.dataDir, 'projects', f.project.id)), false);
  await sleep(2500);
  assert.equal(fs.existsSync(f.lib), false, 'a removed project must not get its skill library back');
});

test('Turning learning off over HTTP stops a running learner cycle before configuring mode off', async (t) => {
  const f = await setup(t, { FAKE_PIPELINE_SKILLS_SLOW_MS: '20000' });
  const pid = await f.learning();
  const started = Date.now();
  const off = await f.req(f.route, { action: 'off' });
  assert.equal(off.code, 200, JSON.stringify(off.value));
  assert.equal(off.value.mode, 'off');
  assert.ok(Date.now() - started < 10000, 'off aborts the learner instead of waiting for it');
  assert.equal(alive(pid), false, 'the learner is gone when off answers');
  const state = (await f.req(f.route)).value;
  assert.equal(state.learning, false);
  assert.equal(state.lastLearn.ok, false);
  assert.match(state.lastLearn.error, /cancelled/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.lib, 'library.json'))).settings.mode, 'off');
});

test('a stale off decision cannot cancel a later learner', async t => {
  const f = await setup(t, { FAKE_PIPELINE_SKILLS_SLOW_MS: '20000' });
  const pid = await f.learning();
  const off = await f.req(f.route, { action: 'off' }, { 'If-Match': '"skills-0"' });
  assert.equal(off.code, 412);
  assert.ok(alive(pid));
  assert.ok((await f.req(f.route)).value.learning);
  assert.equal((await f.req(f.route, { action: 'off' }, { 'If-Match': '"skills-1"' })).code, 200);
  assert.equal(alive(pid), false);
});

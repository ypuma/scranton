import './runtime-env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup } from '../core/fixture-cleanup.js';
import { createProjectRegistry } from '../../src/core/projects.js';
import { listRuns, formatThreadContext, listContextRuns } from '../../src/core/thread.js';
import { startVisualizerServer } from '../../src/server/visualizer-server.js';

async function fixture(t) {
  const parent = path.resolve('.scratch/project-demos');
  fs.mkdirSync(parent, { recursive: true });
  const dir = fs.mkdtempSync(path.join(parent, 'case-'));
  const dataDir = path.join(dir, 'data'), workspace = path.join(dir, 'Sample project');
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'README.md'), 'Original notes\n');
  fs.writeFileSync(path.join(workspace, 'notes.txt'), 'Keep me\n');
  // A scripted shell reports synthetic results. It must not discover or run this test.
  fs.writeFileSync(path.join(workspace, 'test.cjs'), 'require("node:fs").writeFileSync(' + JSON.stringify(path.join(dir, 'executed')) + ', "ran");');
  const registry = createProjectRegistry({ dataDir });
  const project = registry.addProject({ name: 'Demo test', workspace });
  const chat = registry.createChat(project.id);
  const base = '/api/projects/' + project.id + '/chats/' + chat.id;
  const server = await startVisualizerServer({ dataDir, publicDir: dir, port: 0, control: { auth: { close() {} } } });
  cleanup(t, async () => {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const req = async (tail, body, code = 200) => {
    const res = await fetch(server.url + base + tail, { method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', 'X-Scranton-Client': '1' } });
    const data = await res.json();
    assert.equal(res.status, code, tail + ' ' + JSON.stringify(data).slice(0, 280));
    return data;
  };
  async function demo() {
    const previous = (await req('/control')).lastExit?.runId;
    await req('/runs', { workspace, demo: { scenario: 'happy', delayMs: 0 } }, 202);
    const start = Date.now();
    while (Date.now() - start < 30000) {
      const current = await req('/control');
      if (!current.run && current.lastExit && current.lastExit.runId !== previous) {
        assert.equal(current.lastExit.exitCode, 0, current.lastExit.outputTail);
        const events = fs.readFileSync(path.join(chat.hiveDir, 'events.jsonl'), 'utf8').trimEnd().split('\n').map(JSON.parse);
        const first = events.find(e => e.type === 'run_started');
        assert.equal(first.runId, current.lastExit.runId);
        return { ...current.lastExit, workspace: first.workspace };
      }
      await sleep(40);
    }
    assert.fail('Demo did not finish');
  }
  const checkProject = () => {
    assert.equal(fs.existsSync(path.join(dir, 'executed')), false);
    assert.equal(fs.readFileSync(path.join(workspace, 'README.md'), 'utf8'), 'Original notes\n');
    assert.deepEqual(fs.readdirSync(workspace).sort(), ['README.md', 'notes.txt', 'test.cjs']);
  };
  return { dataDir, workspace, project, chat, req, demo, checkProject };
}

test('project demos leave the registered folder untouched and retain a reviewable diff', async t => {
  const f = await fixture(t);
  const result = await f.demo();
  f.checkProject();
  assert.equal(result.mode, 'demo');
  assert.equal((await f.req('/control')).workspace, f.workspace);
  assert.notEqual(result.workspace, f.workspace);
  assert.equal(path.dirname(result.workspace), path.dirname(f.chat.hiveDir));
  assert.match(fs.readFileSync(path.join(result.workspace, 'README.md'), 'utf8'), /Todo CLI/);
  const diff = await f.req('/runs/' + result.runId + '/diff');
  assert.match(diff.content, /todo\.js/);
  assert.doesNotMatch(diff.content, /Original notes/);
});

test('each project demo gets fresh files and undo targets the chosen sample', async t => {
  const f = await fixture(t);
  const first = await f.demo(), second = await f.demo();
  assert.notEqual(first.workspace, second.workspace);
  const undone = await f.req('/undo', { runId: first.runId });
  assert.equal(undone.conflicts.length, 0);
  assert.ok(undone.removed.includes('todo.js'));
  assert.ok(!fs.existsSync(path.join(first.workspace, 'todo.js')));
  assert.ok(fs.existsSync(path.join(second.workspace, 'todo.js')));
  const points = (await f.req('/restore-points')).points;
  assert.ok(points.length === 2 && points.every(p => p.sample === true && !p.workspace));
  f.checkProject();
});

test('scripted Team activity stays in history but out of the next model prompt', async t => {
  const f = await fixture(t);
  const first = await f.demo(), second = await f.demo();
  const runs = listRuns(f.chat.hiveDir);
  assert.deepEqual(runs.map(r => r.runId), [first.runId, second.runId]);
  assert.ok(runs.every(r => r.simulated));
  assert.equal(formatThreadContext(runs), '');
  assert.deepEqual(listContextRuns(f.chat.hiveDir).runs, []);
});

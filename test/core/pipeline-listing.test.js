import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { createPipelineSupervisor, pipelinePending } from '../../src/core/pipeline-supervisor.js';

function setup(t, count = 2) {
  const parent = resolve('.scratch/pipeline/listing');
  fs.mkdirSync(parent, { recursive: true });
  const dir = fs.mkdtempSync(join(parent, 'read-'));
  const dataDir = join(dir, 'data'), chat = { projectId: 'pr', id: 'one' };
  const base = join(dataDir, 'projects/pr/chats/one/pipeline'), runs = join(base, 'runs'), requests = join(base, 'requests');
  const ids = [];
  for (let i = 0; i < count; i++) {
    const id = 'run' + String(i).padStart(6, '0');
    ids.push(id);
    fs.mkdirSync(join(runs, id), { recursive: true });
    fs.writeFileSync(join(runs, id, 'status.json'), JSON.stringify({ schema: 1, run_id: id, status: 'succeeded', created_at: id, task: 'Private task ' + i }));
  }
  const supervisor = createPipelineSupervisor({ dataDir });
  t.after(async () => { await supervisor.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, dataDir, base, runs, requests, ids, chat, list: () => supervisor.list(chat) };
}

test('discovery resolves each Pipeline parent once per call and checks the current status each time', t => {
  const { ids, runs, list } = setup(t, 16);
  const real = t.mock.method(fs.realpathSync, 'native');
  assert.deepEqual(list().runs.map(row => row.runId), ids);
  assert.ok(real.mock.callCount() <= 4 + 2 * ids.length, String(real.mock.callCount()));
  fs.writeFileSync(join(runs, ids[1], 'status.json'), JSON.stringify({ run_id: 'mismatched-id', status: 'awaiting_approval', created_at: ids[1] }));
  assert.equal(list().active, ids[1]);
});

test('a stale launch error cannot hide a valid run and failure-only records still appear', t => {
  const { ids, list, requests } = setup(t);
  fs.mkdirSync(requests);
  fs.writeFileSync(join(requests, ids[0] + '.error.json'), 'invalid and no longer relevant');
  fs.writeFileSync(join(requests, 'failed00.error.json'), JSON.stringify({ message: 'Not started' }));
  fs.writeFileSync(join(requests, 'failed00.json.launch.json'), JSON.stringify({ createdAt: '2026', task: 'Failed task' }));
  const rows = list().runs;
  assert.deepEqual(rows.map(row => row.status), ['failed', 'succeeded', 'succeeded']);
  assert.equal(rows[0].task, 'Failed task');
});

for (const part of ['base', 'runs', 'run', 'file', 'hardlink', 'requests']) {
  test('a previously listed Pipeline path cannot redirect the next scan through ' + part, t => {
    const { ids, base, runs, list, dataDir, chat, requests } = setup(t);
    assert.equal(list().runs.length, 2);
    const target = { base, runs, run: join(runs, ids[0]), file: join(runs, ids[0], 'status.json'),
      hardlink: join(runs, ids[0], 'status.json'), requests }[part];
    if (part === 'requests') fs.mkdirSync(requests);
    const real = target + '-prior';
    fs.renameSync(target, real);
    if (part === 'hardlink') fs.linkSync(real, target);
    else if (part === 'file') {
      try { fs.symlinkSync(join(runs, ids[1], 'status.json'), target); }
      catch (error) { if (error.code === 'EPERM') return t.skip('File links unavailable'); throw error; }
    } else fs.symlinkSync(part === 'run' ? join(runs, ids[1]) : real, target, 'junction');
    assert.throws(list, { status: 403 });
    assert.throws(() => pipelinePending(dataDir, chat), { status: 403 });
  });
}

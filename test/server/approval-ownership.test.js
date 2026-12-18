import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { deserialize, serialize } from 'node:v8';
import { fixture, until } from './agent-fixture.js';
import { createAccess } from '../../src/core/access.js';
import { runCli } from '../../src/core/cli.js';
import { agentWorkflowId } from '../../src/core/agent/identity.js';
import { acquireRunLease, ownerRevision, releaseRunLease, stopForLease } from '../../src/core/run-lease.js';

async function approval(f, options = {}) {
  const runner = f.start([{ toolCalls: [{ id: 'check', name: 'write', arguments: { path: 'report', content: 'ok' } }] },
    { text: '[TASK_COMPLETE]' }], { approvals: { tools: ['write'], timeoutSeconds: 60 }, ...options });
  await until(() => f.runtime.getEvent(runner.workflowId, 'agent_state', { timeoutSeconds: 0 }), item => item?.phase === 'waiting_approval');
  return runner;
}

const vote = runner => ({ workflowId: runner.workflowId, step: 'tool:0:0', callId: 'check', approved: true });
const list = async f => (await (await f.request(f.prefix + '/approvals')).json()).approvals;
const own = f => acquireRunLease(f.hive, { runId: 'r1', startedAt: new Date().toISOString() }, { heartbeat: true });

async function cli(f, runner, ...scope) {
  let text = '';
  const sink = { write: v => { text += v; } };
  const code = await runCli(['approve', runner.workflowId, 'check', '--yes', '--step', 'tool:0:0', ...scope], {
    cwd: f.dir, env: { SCRANTON_CREDENTIALS_DIR: path.join(f.dir, 'credentials'), PI_CODING_AGENT_DIR: path.join(f.dir, 'imports') },
    stdout: sink, stderr: sink,
  });
  return { code, text };
}

for (const why of ['finished', 'gone', 'replaced', 'released', 'stopping']) {
  for (const method of ['http', 'cli']) test('a ' + why + ' run cannot collect an approval through ' + method, async t => {
    const f = await fixture(t);
    const lease = own(f);
    const runner = await approval(f, { approvalOwner: ownerRevision(lease) });
    assert.equal((await list(f)).length, 1);
    if (why === 'finished') fs.writeFileSync(path.join(f.hive, 'state.json'), JSON.stringify({ runId: 'r1', status: 'finished' }));
    else if (why === 'gone') fs.writeFileSync(path.join(f.hive, 'control/heartbeat.json'), JSON.stringify({
      v: 1, pid: 2147483647, runId: 'r1', instance: lease.instance, at: new Date().toISOString(),
    }));
    else if (why === 'stopping') stopForLease(f.hive, () => true);
    else {
      releaseRunLease(f.hive, lease.token);
      if (why === 'replaced') own(f); // same run ID, different owner
    }
    const lingering = await list(f);
    if (method === 'http') assert.equal((await f.request('/api/approvals', vote(runner))).status, 404);
    else {
      const result = await cli(f, runner, '--hive', f.hive);
      assert.equal(result.code, 1, result.text);
      assert.match(result.text, /not pending/i);
    }
    assert.deepEqual(lingering, []);
    assert.equal((await f.runtime.retrieveWorkflow(runner.workflowId).getStatus()).status, 'PENDING');
    assert.equal(fs.existsSync(path.join(f.dir, 'workspace/report')), false);
  });
}

test('invalid deadlines are inactive for both HTTP methods', async t => {
  const f = await fixture(t);
  const workflowId = agentWorkflowId({ hiveDir: f.hive, runId: 'bad' });
  f.runtime.db.prepare('INSERT INTO workflows(id,name,args,executor,version,status) VALUES(?,?,?,?,?,?)')
    .run(workflowId, 'scranton.agent.v1', serialize([]), 'test', '1', 'PENDING');
  const detail = { workflowId, step: 'tool:0:0', callId: 'check', deadline: 'bad date', tool: 'write', args: {} };
  f.runtime.db.prepare('INSERT INTO events(workflow,key,value) VALUES(?,?,?)').run(workflowId, 'agent_state',
    serialize({ phase: 'waiting_approval', detail }));
  assert.deepEqual(await list(f), []);
  assert.equal((await f.request('/api/approvals', vote({ workflowId }))).status, 409);
});

test('an unrelated snapshot does not discard an independently managed workflow', async t => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.hive, 'state.json'), JSON.stringify({ runId: 'previous', status: 'finished' }));
  const runner = await approval(f);
  assert.equal((await list(f)).length, 1);
  assert.equal((await f.request('/api/approvals', vote(runner))).status, 202);
  assert.ok((await runner.done).ok);
});

test('a live owner with an old heartbeat is still allowed to receive a decision', async t => {
  const f = await fixture(t);
  const lease = own(f);
  fs.writeFileSync(path.join(f.hive, 'control/heartbeat.json'), JSON.stringify({
    v: 1, pid: process.pid, runId: 'r1', instance: lease.instance, at: '2021-01-01T00:00:00Z',
  }));
  const runner = await approval(f, { approvalOwner: ownerRevision(lease) });
  const item = (await list(f))[0];
  assert.ok(item);
  assert.doesNotMatch(JSON.stringify(item), new RegExp([lease.token, lease.instance, ownerRevision(lease)].join('|')));
  assert.equal((await f.request('/api/approvals', vote(runner))).status, 202);
  assert.ok((await runner.done).ok);
});

test('the CLI and HTTP accept the same explicitly scoped workflow only in its own project chat', async t => {
  const f = await fixture(t, true);
  const [, , , projectId, , chatId] = f.prefix.split('/');
  const runner = await approval(f, { projectId, chatId });
  const scope = ['--data', path.join(f.dir, 'data'), '--project', projectId, '--chat'];
  assert.equal((await list(f)).length, 1);
  assert.equal((await cli(f, runner, ...scope, f.foreign.split('/').at(-1))).code, 1);
  assert.equal((await cli(f, runner, '--hive', f.hive)).code, 1);
  const result = await cli(f, runner, ...scope, chatId);
  assert.equal(result.code, 0, result.text);
  assert.ok((await runner.done).ok);
});

function pauseVerdicts(t, f) {
  const context = f.runtime.context.bind(f.runtime);
  const hold = Promise.withResolvers();
  t.mock.method(f.runtime, 'context', id => {
    const wf = context(id);
    return { ...wf, recv: async (...args) => {
      if (args[0] === 'tool_approval') await hold.promise;
      return wf.recv(...args);
    } };
  });
  return hold;
}

for (const first of [false, true]) test('the first ' + (first ? 'approval' : 'denial') + ' wins across CLI and HTTP while the worker is paused', async t => {
  const f = await fixture(t);
  const hold = pauseVerdicts(t, f);
  const runner = await approval(f);
  const send = approved => f.request('/api/approvals', { ...vote(runner), approved });
  try {
    assert.equal((await send(first)).status, 202);
    const duplicate = await send(first);
    const conflict = await send(!first);
    const other = await cli(f, runner, '--hive', f.hive);
    assert.equal(duplicate.status, 202);
    assert.equal(conflict.status, 409);
    assert.deepEqual(await conflict.json(), { code: 'approval_conflict', recorded: first ? 'approve' : 'deny' });
    assert.equal(other.code, first ? 0 : 1);
    if (!first) assert.match(other.text, /already.*denied/i);
  } finally { hold.resolve(); }
  assert.equal((await runner.done).ok, true);
  assert.equal(fs.existsSync(path.join(f.dir, 'workspace/report')), first);
});

test('an unreadable managed owner is unavailable and can recover without losing a decision', async t => {
  const f = await fixture(t);
  const lease = own(f);
  const runner = await approval(f, { approvalOwner: ownerRevision(lease) });
  const file = path.join(f.hive, 'control/owner.json');
  const original = fs.readFileSync(file);
  fs.writeFileSync(file, '{');
  try {
    assert.equal((await f.request('/api/approvals')).status, 503);
    assert.equal((await f.request('/api/approvals', vote(runner))).status, 503);
    const failed = await cli(f, runner, '--hive', f.hive);
    assert.equal(failed.code, 1);
    assert.match(failed.text, /ownership.*retry/i);
  } finally { fs.writeFileSync(file, original); }
  assert.equal((await list(f)).length, 1);
  assert.equal((await f.request('/api/approvals', vote(runner))).status, 202);
  assert.equal((await runner.done).ok, true);
});

test('one ownership read per poll regardless of queue depth, followed by a fresh check for every verdict', async t => {
  const f = await fixture(t);
  const lease = own(f);
  fs.writeFileSync(path.join(f.hive, 'state.json'), JSON.stringify({ runId: 'r1', status: 'running' }));
  const r = await approval(f, { approvalOwner: ownerRevision(lease) });
  const sql = f.runtime.db;
  const row = sql.prepare("SELECT value FROM events WHERE workflow=? AND key='agent_state'").get(r.workflowId);
  for (let n = 1; n < 16; n++) {
    const id = r.workflowId + '-' + n;
    sql.prepare('INSERT INTO workflows(id,name,args,executor,version,status) SELECT ?,name,args,executor,version,status FROM workflows WHERE id=?').run(id, r.workflowId);
    const data = deserialize(row.value);
    data.detail.workflowId = id;
    sql.prepare("INSERT INTO events(workflow,key,value) VALUES(?,'agent_state',?)").run(id, serialize(data));
  }
  const reads = {}, read = fs.readFileSync;
  const spy = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    const name = typeof file === 'string' && file.startsWith(f.hive) && path.basename(file);
    if (['owner.json', 'state.json', 'heartbeat.json'].includes(name)) reads[name] = (reads[name] ?? 0) + 1;
    return read(file, ...args);
  });
  assert.equal((await list(f)).length, 16);
  spy.mock.restore();
  assert.deepEqual(reads, { 'owner.json': 1, 'state.json': 1, 'heartbeat.json': 1 });
  stopForLease(f.hive, () => true);
  assert.equal((await f.request('/api/approvals', vote(r))).status, 404);
  assert.deepEqual(await list(f), []);
});

for (const mode of ['read', 'write']) test('access confirmations compare effective grant including implicit write after ' + mode, async t => {
  const f = await fixture(t);
  const home = path.join(f.dir, 'home');
  const outside = path.join(home, 'Documents');
  fs.mkdirSync(outside, { recursive: true });
  const access = createAccess({ home, hiveDir: f.hive, env: { SCRANTON_CREDENTIALS_DIR: path.join(home, 'store') } });
  const hold = pauseVerdicts(t, f);
  const runner = f.start([{ toolCalls: [{ id: 'check', name: 'request_access',
    arguments: { path: outside, mode: 'write', reason: 'Write report' } }] }, { text: '[TASK_COMPLETE]' }], { access });
  const send = grant => f.request('/api/approvals', { ...vote(runner), grant });
  try {
    await until(() => list(f), list => list.length);
    assert.equal((await send(mode)).status, 202);
    assert.equal((await send(mode)).status, 202);
    assert.equal((await send()).status, mode === 'write' ? 202 : 409);
    const conflict = await send(mode === 'read' ? 'write' : 'read');
    assert.equal(conflict.status, 409);
    assert.deepEqual(await conflict.json(), { code: 'approval_conflict', recorded: mode });
    const answer = await cli(f, runner, '--hive', f.hive, '--grant', mode === 'read' ? 'write' : 'read');
    assert.equal(answer.code, 1, answer.text);
    assert.match(answer.text, new RegExp('already granted ' + mode + ' access'));
  } finally { hold.resolve(); }
  assert.equal((await runner.done).ok, true);
  assert.equal(access.roots()[0].mode, mode);
});

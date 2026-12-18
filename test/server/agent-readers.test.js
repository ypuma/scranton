// Real SQLite readers, with a controllable response sink to hold HTTP drain.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { join, resolve } from 'node:path';
import { agentHiveScopePrefix } from '../../src/core/agent/identity.js';
import { createDurableClient } from '../../src/core/durable/index.js';
import { encode } from '../../src/core/durable/shared.js';
import { createAgentRoutes } from '../../src/server/agent-routes.js';
import { events } from './agent-fixture.js';

async function fixture(t) {
  const root = resolve('.scratch/server-switch');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'readers-'));
  const config = { hiveDir: dir, env: {} };
  const writer = await createDurableClient(config);
  const scope = { projectId: 'p_', chatId: 'c' };
  const prefix = agentHiveScopePrefix(dir) + 'r/dev/';
  const explicit = 'scr:p_/c/r/dev/';
  const counters = { rows: 0, decoded: 0, lists: 0 };
  const insert = writer.db.prepare('INSERT INTO workflows(id,name,args,executor,version,status) VALUES(?,?,?,?,?,?)');
  const append = writer.db.prepare('INSERT INTO streams(workflow,key,offset,value,closed) VALUES(?,?,?,?,?)');
  const state = status => writeFileSync(join(dir, 'state.json'), JSON.stringify({ runId: 'r', status }));
  const add = (id, values, { status = 'SUCCESS', closed = true } = {}) => {
    insert.run(id, 'scranton.agent.v1', encode([]), 'live', 'v', status);
    values.forEach((value, i) => append.run(id, 'output', i, encode({ delta: value }), 0));
    if (closed) append.run(id, 'output', values.length, encode(null), 1);
  };
  const routes = createAgentRoutes({ createClient: async () => {
    const client = await createDurableClient(config);
    const list = client.listWorkflows.bind(client), read = client.readStream.bind(client);
    client.listWorkflows = async filter => {
      const rows = await list(filter);
      counters.rows += rows.length;
      counters.lists++;
      counters.afterList?.(counters.lists);
      return rows;
    };
    client.readStream = async function* (...args) {
      for await (const row of read(...args)) {
        counters.decoded++;
        yield row;
      }
    };
    return client;
  } });
  t.after(async () => { routes.close(); await writer.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  const read = async (offset = 0, { slow = false, approval = false } = {}) => {
    const req = { url: '/stream?fromOffset=' + offset, headers: {}, method: 'GET' };
    const res = new EventEmitter();
    let data = '', blocked = slow;
    res.writeHead = status => { assert.equal(status, 200); res.headersSent = true; };
    res.flushHeaders = () => {};
    res.write = chunk => {
      data += chunk;
      if (!blocked) return true;
      blocked = false;
      setTimeout(() => res.emit('drain'), 220);
      return false;
    };
    res.end = text => { data += text ?? ''; };
    res.destroy = () => assert.fail('Unexpected stream failure');
    const timer = setTimeout(() => res.emit('close'), 2500);
    try {
      if (approval) {
        await routes.approvals(req, res, dir, scope);
        return JSON.parse(data);
      }
      await routes.stream(req, res, dir, 'r', 'dev', scope);
      return events(data);
    } finally { clearTimeout(timer); }
  };
  return { dir, counters, state, add, read, writer, prefix, explicit };
}

test('reconnect seeks directly across empty, closed and unclosed invocations in mixed-scope creation order', async t => {
  const { counters, add, read, writer, prefix, explicit } = await fixture(t);
  writer.transaction(() => {
    for (let i = 0; i < 300; i++) add('scr:p_/c/old-' + i + '/dev/one', []);
    add(prefix + 'one', ['a', 'b', 'c']);
    add('scr:p1/c/r/dev/one', ['other']);
    add(explicit + 'two', []);
    add(explicit + 'three', ['d', 'e'], { closed: false });
    add(prefix + 'four', ['f']);
  });
  const expected = [...'abcdef'];
  for (let offset = 0; offset <= expected.length + 2; offset++) {
    counters.decoded = counters.rows = 0;
    const output = await read(offset);
    assert.deepEqual(output.slice(0, -1).map(e => e.data.delta), expected.slice(offset));
    assert.deepEqual(output.slice(0, -1).map(e => e.id), expected.slice(offset).map((_, i) => String(i + offset)));
    assert.equal(output.at(-1).data.status, 'SUCCESS');
    assert.equal(counters.decoded, expected.slice(offset).length);
    assert.ok(counters.rows <= 8, 'a stream query should return only the four matching invocations');
  }
  counters.rows = 0;
  assert.deepEqual(await read(0, { approval: true }), { approvals: [] });
  assert.equal(counters.rows, 0, 'pending approval lookups must skip completed workflows');
});

test('a late final invocation created during listing is not lost when the owner finishes', async t => {
  const { state, counters, add, read, prefix } = await fixture(t);
  state('running');
  add(prefix + 'first', ['first']);
  counters.afterList = count => {
    if (count === 2) {
      add(prefix + 'last', ['last']);
      state('finished');
    }
  };
  const rows = await read();
  assert.deepEqual(rows.slice(0, -1).map(e => e.data.delta), ['first', 'last']);
  assert.equal(rows.at(-1).data.status, 'SUCCESS');
});

test('backpressure cannot interrupt the drain of already persisted output on a dead run', async t => {
  const { state, add, read, prefix, writer } = await fixture(t);
  state('aborted');
  const values = Array.from({ length: 270 }, (_, i) => 'chunk-' + i);
  writer.transaction(() => add(prefix + 'orphan', values, { status: 'PENDING', closed: false }));
  const rows = await read(2, { slow: true });
  assert.deepEqual(rows.slice(0, -1).map(e => e.data.delta), values.slice(2));
  assert.equal(rows.at(-1).data.status, 'interrupted');
  assert.equal((await writer.retrieveWorkflow(prefix + 'orphan').getStatus()).status, 'PENDING');
});

test('a cursor ahead of an active invocation still advances by the actual stream length', async t => {
  const { state, add, read, prefix, writer } = await fixture(t);
  state('running');
  add(prefix + 'first', ['first'], { status: 'PENDING', closed: false });
  setTimeout(() => {
    writer.db.prepare('INSERT INTO streams VALUES (?,?,?,?,0)').run(prefix + 'first', 'output', 1, encode({ delta: 'second' }));
    writer.db.prepare("UPDATE workflows SET status='SUCCESS' WHERE id=?").run(prefix + 'first');
    add(prefix + 'last', ['third', 'fourth']);
    state('finished');
  }, 50);
  const output = await read(3);
  assert.deepEqual(output.slice(0, -1).map(e => [e.id, e.data.delta]), [['3', 'fourth']]);
  assert.equal(output.at(-1).data.status, 'SUCCESS');
});

test('temporarily malformed run snapshots do not lose the next invocation', async t => {
  const { add, prefix, read, state, dir } = await fixture(t);
  add(prefix + 'one', ['early']);
  writeFileSync(join(dir, 'state.json'), '{');
  const later = setTimeout(() => {
    state('running');
    add(prefix + 'two', ['later']);
    state('finished');
  }, 150);
  t.after(() => clearTimeout(later));
  const result = await read();
  assert.deepEqual(result.slice(0, -1).map(e => e.data.delta), ['early', 'later']);
  assert.equal(result.at(-1).data.status, 'SUCCESS');
});

for (const close of ['reader', 'server']) test(close + ' may disconnect while the durable client is opening', async () => {
  const opened = Promise.withResolvers(), release = Promise.withResolvers();
  let stops = 0, lists = 0;
  const routes = createAgentRoutes({ createClient: async () => {
    opened.resolve();
    await release.promise;
    return { async shutdown() { stops++; }, async listWorkflows() { lists++; return []; } };
  } });
  const res = new EventEmitter();
  res.end = () => { res.destroyed = true; };
  const stream = routes.stream({ headers: {}, url: '/stream' }, res, resolve('.scratch/server-switch'), 'run', 'one');
  await opened.promise;
  if (close === 'server') routes.close();
  else { res.destroyed = true; res.emit('close'); }
  release.resolve();
  await stream;
  assert.equal(lists, 0);
  assert.equal(stops, 1);
});

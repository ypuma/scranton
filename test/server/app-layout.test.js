import './docker-model-env.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { startVisualizerServer } from '../../src/server/visualizer-server.js';
import { createLayoutStore } from '../../visualizer/public/js/layout-store.js';

const route = '/api/app/layout';
const defaults = { 'X-Scranton-Client': '1', 'Content-Type': 'application/json' };

function fixture(t) {
  const root = path.resolve('.scratch/layout-test');
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'app-'));
  const dataDir = path.join(dir, 'data');
  const servers = [];
  t.after(async () => {
    for (const server of servers) await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function launch(control = true, single = false) {
    const server = await startVisualizerServer({
      ...(single ? { hiveDir: path.join(dir, 'hive') } : { dataDir }),
      control: control ? { auth: { close() {} } } : undefined,
      publicDir: path.join(dir, 'public'), port: 0,
    });
    servers.push(server);
    const url = server.url + route;
    const client = createLayoutStore({
      fetcher: (name, opts) => fetch(server.url + name, opts),
      storage: () => { throw new Error('No origin storage'); },
    });
    return { server, client, url,
      get: () => fetch(url, { headers: defaults }).then(r => r.json()).then(r => r.entries),
      post: (patch, headers) => fetch(url, { method: 'POST', headers: { ...defaults, ...headers }, body: JSON.stringify(patch) }),
    };
  }
  return { launch, file: path.join(dataDir, 'desktop-layout.json') };
}

test('layout survives ten loopback launches without relying on cookies or origin storage', async t => {
  const { launch } = fixture(t);
  const values = {
    'scranton.prefs': '{"density":"compact","motion":"subtle","color":false}',
    'scranton.plan.layout': '{"list":true}',
    'scranton.thinking.layout': '{"order":["leader","worker.2"],"list":true}',
    'scranton.details.open.run_1': '{"approval":false,"usage":true}',
    'scranton.folds': '{"lanes":true}',
    'scranton.navCollapsed': '["project-id"]',
    'scranton.side': 'changes',
    'scranton.run_rail': 'closed',
    'scranton.view_mode': 'dashboard',
  };
  const ports = new Set();
  for (let i = 0; i <= 10; i++) {
    const { server, client } = await launch();
    ports.add(server.port);
    await client.connect(3000);
    if (i) {
      for (const [k, v] of Object.entries(values)) assert.equal(client.get(k), v);
      assert.equal(client.get('scranton.width.projects'), String(241 + i));
    } else for (const [k, v] of Object.entries(values)) client.set(k, v);
    client.set('scranton.width.projects', String(242 + i));
    await client.settled();
    assert.equal(client.snapshot(), 'desktop');
    await server.close();
  }
  assert.ok(ports.size > 1);
});

test('layout is controlled Registry only, with the same request guards on reads and writes', async t => {
  const { launch } = fixture(t);
  const { url, post } = await launch();
  const entry = { 'scranton.side': 'plan' };
  const foreign = { Origin: 'https://other.invalid' };
  assert.equal((await fetch(url)).status, 403);
  assert.equal((await fetch(url, { headers: { ...defaults, ...foreign } })).status, 403);
  assert.equal((await post(entry, foreign)).status, 403);
  assert.equal((await post(entry, { 'X-Scranton-Client': '' })).status, 403);
  assert.equal((await post(entry, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post({ a: 'x'.repeat(262145) })).status, 413);
  assert.equal((await fetch(url, { method: 'DELETE', headers: defaults })).status, 405);
  for (const server of [await launch(false), await launch(true, true)]) {
    assert.equal((await fetch(server.url, { headers: defaults })).status, 404);
    const denied = await server.post(entry);
    assert.equal(denied.status, 405);
    assert.equal(denied.headers.get('Allow'), 'GET, HEAD');
  }
});

test('patches are all-or-nothing and concurrent windows cannot erase unrelated preferences', async t => {
  const { launch, file } = fixture(t);
  const a = await launch(), b = await launch();
  const safe = { 'scranton.width.browser': '540' };
  for (const [key, value] of [
    ['scranton.trust', 'true'], ['scranton.runDefaults', '{"sandbox":"host"}'],
    ['scranton.preview_url', 'http://localhost:3000/'], ['scranton.width.plan', '8192'],
    ['scranton.prefs', '{"density":"compact","color":true,"motion":"off","model":"private"}'],
    ['scranton.plan.open.bad/key', '{}'], ['scranton.details.layout', '{"order":["my/file"]}'],
    ['scranton.thinking.layout', '{"list":true,"text":"private"}'],
    ['scranton.folds', '{"__proto__":true}'], ['__proto__', 'true'], ['scranton.nav', 3],
  ]) assert.equal((await a.post({ ...safe, [key]: value })).status, 400, key);
  assert.deepEqual(await a.get(), {});
  const other = { 'scranton.width.plan': '450', 'scranton.side': 'changes' };
  const results = await Promise.all([a.post(safe), b.post(other)]);
  assert.deepEqual(results.map(r => r.status), [200, 200]);
  assert.deepEqual(await a.get(), { ...safe, ...other });
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /private|trust|localhost/);
});

test('damaged and oversized layout files do not break reads or release unexpected keys', async t => {
  const { launch, file } = fixture(t);
  const { get, post } = await launch();
  for (const content of ['{', 'x'.repeat(250000), '{"version":1,"entries":{"scranton.trust":"yes","foo":1}}']) {
    fs.writeFileSync(file, content);
    assert.deepEqual(await get(), {});
  }
  assert.equal((await post({ 'scranton.side': 'plan' })).status, 200);
  for (let i = 0; i < 10; i++) {
    const rows = Array.from({ length: 10 }, (_, j) => ['scranton.plan.open.id' + (i * 10 + j), '{"item.a":true}']);
    assert.equal((await post(Object.fromEntries(rows))).status, 200);
  }
  const saved = await get();
  assert.equal(Object.keys(saved).length, 97);
  assert.equal(saved['scranton.side'], 'plan');
  assert.equal(saved['scranton.plan.open.id0'], undefined);
  assert.equal(saved['scranton.plan.open.id99'], '{"item.a":true}');
});

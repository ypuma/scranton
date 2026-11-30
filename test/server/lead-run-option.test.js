import '../core/isolation-test-root.js';
import './runtime-env.js';
import { modelWindows } from './model-windows-fixture.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { readRunLease, releaseRunLease } from '../../src/core/run-lease.js';
import { startVisualizerServer } from '../../src/server/visualizer-server.js';

process.env.SCRANTON_FAKE_SCENARIO ??= 'happy';
delete process.env.SCRANTON_LEAD;

async function setup(t) {
  const root = path.resolve('.scratch/lead-ui/server'); fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'run-')), hive = path.join(dir, 'hive');
  const f = { args: undefined, child: null };
  const server = await startVisualizerServer({ hiveDir: hive, publicDir: dir, port: 0, control: { modelWindows, workspace: path.join(dir, 'ws'), auth: { close() {} }, runner: (_exe, argv) => { f.args = argv; f.child = Object.assign(new EventEmitter(), { pid: 123 }); return f.child; } } });
  f.finish = () => { const lease = readRunLease(hive); if (lease) releaseRunLease(hive, lease.token); f.child?.emit('close', 0); f.child = null; };
  t.after(async () => { f.finish(); await server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  f.req = async (route, body) => {
    const res = await fetch(server.url + route, { method: body === undefined ? 'GET' : 'POST', headers: { 'X-Scranton-Client': '1', 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, value: await res.json() };
  };
  return f;
}

const routes = ['/api/runs', '/api/projects/default/chats/default/runs'];

test('both run routes validate lead, forward explicit true/false and leave omission to the defaults', async (t) => {
  const f = await setup(t);
  for (const route of routes) {
    for (const lead of ['true', 1, null, {}]) {
      f.args = undefined;
      const res = await f.req(route, { request: 'test', trustedHost: true, lead });
      assert.equal(res.status, 400);
      assert.equal(res.value.error, 'Invalid lead');
      assert.equal(f.args, undefined);
    }
    for (const lead of [true, false, undefined]) {
      const res = await f.req(route, { request: 'test', trustedHost: true, lead });
      assert.equal(res.status, 202, JSON.stringify(res.value));
      assert.equal(f.args.includes('--lead'), lead === true);
      assert.equal(f.args.includes('--no-lead'), lead === false);
      f.finish();
    }
    const demo = await f.req(route, { demo: { scenario: 'happy', delayMs: 0 }, lead: true });
    assert.equal(demo.status, 202, JSON.stringify(demo.value));
    assert.ok(f.args.includes('--lead'));
    assert.ok(f.args.includes('demo'));
    f.finish();
  }
});

test('lead with noPlan is refused before spawning, also when lead comes from the defaults', async (t) => {
  const f = await setup(t);
  for (const route of routes) {
    f.args = undefined;
    const res = await f.req(route, { request: 'test', trustedHost: true, lead: true, noPlan: true });
    assert.equal(res.status, 400);
    assert.equal(res.value.error, 'Lead mode needs the Planner: lead cannot be combined with noPlan');
    assert.equal(f.args, undefined);
    const plain = await f.req(route, { request: 'test', trustedHost: true, lead: false, noPlan: true });
    assert.equal(plain.status, 202, JSON.stringify(plain.value));
    assert.ok(f.args.includes('--no-plan') && f.args.includes('--no-lead'));
    f.finish();
  }
  process.env.SCRANTON_LEAD = '1';
  t.after(() => { delete process.env.SCRANTON_LEAD; });
  f.args = undefined;
  const res = await f.req(routes[0], { request: 'test', trustedHost: true, noPlan: true });
  assert.equal(res.status, 400);
  assert.equal(f.args, undefined);
  const off = await f.req(routes[0], { request: 'test', trustedHost: true, noPlan: true, lead: false });
  assert.equal(off.status, 202, JSON.stringify(off.value));
  f.finish();
});

test('control discovery reports execution.lead only when it is on', async (t) => {
  const f = await setup(t);
  const off = (await f.req('/api/control')).value.defaults.execution;
  assert.equal(Object.hasOwn(off, 'lead'), false);
  process.env.SCRANTON_LEAD = '1';
  t.after(() => { delete process.env.SCRANTON_LEAD; });
  assert.equal((await f.req('/api/control')).value.defaults.execution.lead, true);
});

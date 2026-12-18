import assert from 'node:assert/strict';
import test from 'node:test';
import { createLayoutStore } from '../../visualizer/public/js/layout-store.js';

const side = 'scranton.side';
const width = 'scranton.width.plan';
const opened = entries => ({ ok: true, json: async () => ({ entries }) });
function local() {
  const values = new Map();
  return () => ({ getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) });
}

test('regular clients use only localStorage and requests never copy unrelated preferences', async () => {
  const calls = [];
  const store = createLayoutStore({ storage: local(), fetcher: async (url, opts) => {
    calls.push(opts);
    return opened({ [side]: 'changes', 'scranton.runDefaults': '{"sandbox":"host"}' });
  } });
  store.set(side, 'browser');
  assert.equal(store.get(side), 'browser');
  assert.equal(calls.length, 0);
  await store.connect();
  assert.equal(store.get(side), 'changes');
  assert.equal(store.get('scranton.runDefaults'), null);
  store.set('scranton.preview_url', 'http://localhost:3000/path');
  store.set('scranton.trust', 'yes');
  store.set(width, '400');
  await store.settled();
  assert.equal(calls.length, 2);
  assert.deepEqual(JSON.parse(calls[1].body), { [width]: '400' });
});

test('serializes, coalesces rapid changes and drains new edits even after an earlier failure', async () => {
  const writes = [], statuses = [];
  let release;
  const store = createLayoutStore({ storage: local(), fetcher: async (url, opts) => {
    if (!opts.body) return opened({});
    writes.push(JSON.parse(opts.body));
    if (writes.length === 1) return new Promise(resolve => { release = resolve; });
    return { ok: true };
  } });
  const unsubscribe = store.subscribe(() => statuses.push(store.snapshot()));
  await store.connect();
  store.set(width, '410');
  store.set(width, '420');
  await Promise.resolve();
  store.set(width, '430');
  store.set(side, 'changes');
  assert.deepEqual(writes, [{ [width]: '420' }]);
  release({ ok: false });
  await store.settled();
  assert.deepEqual(writes[1], { [width]: '430', [side]: 'changes' });
  assert.equal(store.get(width), '430');
  assert.deepEqual(statuses.slice(-2), ['local', 'desktop']);
  unsubscribe();
});

test('a late response cannot replace local choices, missing storage cannot prevent startup', async () => {
  const store = createLayoutStore({ storage: local(), fetcher: (_, { signal }) => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve(opened({ [side]: 'changes' })));
  }) });
  store.set(side, 'plan');
  await store.connect(5);
  assert.equal(store.get(side), 'plan');
  const disabled = createLayoutStore({ storage() { throw new Error('disabled'); }, fetcher: async () => ({ ok: false }) });
  await disabled.connect();
  assert.equal(disabled.set(side, 'plan'), false);
  assert.equal(disabled.get(side), null);
  assert.equal(disabled.snapshot(), 'local');
});

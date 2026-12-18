// Opt-in local checks for the project writer. Each client is a separate
// Node process. Only generated files under .scratch are used.
import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createContextStore, notesRevision } from '../src/core/context/store.js';

const file = fileURLToPath(import.meta.url);
const rule = (value) => ({ mode: 'tokens', value: value + 1000 });
const make = (data) => createContextStore(data, 'sample');
const [command, root, option] = process.argv.slice(2);

function client(data, id) {
  const store = make(data);
  process.on('message', async ({ round, prior }) => {
    const start = performance.now();
    let retries = 0;
    while (true) {
      try {
        if (prior) store.setNotes(id, prior);
        else store.configure({ models: { [id]: rule(round) } });
        break;
      } catch (error) {
        if (error.status !== 409) throw error;
        if (/context changed/i.test(error.message) && prior) return process.send({ conflict: true });
        if (++retries > 80) throw error;
        await delay(1);
      }
    }
    process.send({ ms: performance.now() - start, retries });
  });
  process.send('ready');
}

function interrupt(data, cut) {
  let index = 0;
  const ops = ['openSync', 'writeFileSync', 'fsyncSync', 'renameSync'];
  for (const op of ops) {
    const real = fs[op];
    fs[op] = (...args) => {
      const current = op === 'renameSync' ? basename(args[1]) === 'notes.md'
        : op === 'openSync' ? args[0].endsWith('.tmp') : typeof args[0] === 'number';
      if (current && ++index === cut) process.exit(77);
      const result = real(...args);
      if (current && ++index === cut) process.exit(77);
      return result;
    };
  }
  make(data).setNotes('after');
  process.exit(0);
}

async function verify(rounds) {
  assert.ok(Number.isInteger(rounds) && rounds > 0 && rounds < 100000);
  const base = resolve('.scratch/context-verification');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(join(base, 'owner-'));
  const children = [];
  try {
    const store = make(dir);
    const single = [], commits = [];
    for (let i = 0; i < rounds; i++) {
      const start = performance.now();
      store.configure({ crossChat: false });
      single.push(performance.now() - start);
    }
    const ids = ['left', 'right'];
    await Promise.all(ids.map(async (id) => {
      const child = fork(file, ['client', dir, id]);
      children.push(child);
      assert.equal((await once(child, 'message', { signal: AbortSignal.timeout(10000) }))[0], 'ready');
    }));
    const race = (msg) => Promise.all(children.map(async (child) => {
      const response = once(child, 'message', { signal: AbortSignal.timeout(5000) });
      child.send(msg);
      return (await response)[0];
    }));
    const probe = process.argv.includes('--readers');
    const readers = { reads: 0, rejectedFirstReads: 0, failedFreshReads: 0 };
    function observe() {
      const strict = make(dir);
      if (strict.settings().crossChat || strict.degraded) readers.rejectedFirstReads++;
      const live = createContextStore(dir, 'sample', undefined, { retryReplacement: true });
      if (live.settings().crossChat || live.degraded) readers.failedFreshReads++;
      readers.reads++;
    }
    for (let i = 1; i <= rounds; i++) {
      const pending = race({ round: i });
      if (probe) {
        let active = true;
        pending.then(() => { active = false; }, () => { active = false; });
        while (active) {
          observe();
          await new Promise(resolve => setImmediate(resolve));
        }
      }
      commits.push(...await pending);
      assert.deepEqual(store.settings().models, { left: rule(i), right: rule(i) });
    }
    assert.equal(readers.failedFreshReads, 0, JSON.stringify(readers));
    const competing = Math.min(100, rounds);
    for (let i = 0; i < competing; i++) {
      store.setNotes('base');
      const results = await race({ prior: notesRevision('base') });
      assert.equal(results.filter((r) => r.conflict).length, 1);
      assert.equal(store.notes().text, ids[results.findIndex((r) => !r.conflict)]);
    }
    let interrupted = 0;
    for (let i = 1; i <= 8; i++) {
      store.setNotes('before');
      const child = spawnSync(process.execPath, [file, 'interrupt', dir, String(i)], { timeout: 10000 });
      assert.equal(child.status, 77, child.stderr?.toString());
      assert.equal(store.notes().text, i === 8 ? 'after' : 'before');
      store.setNotes('recovered');
      assert.equal(store.notes().text, 'recovered');
      interrupted++;
    }
    const stats = (times) => {
      const values = times.toSorted((a, b) => a - b);
      const at = (p) => +values[Math.floor(values.length * p)].toFixed(3);
      return { medianMs: at(.5), p95Ms: at(.95) };
    };
    console.log(JSON.stringify({ merges: commits.length, competing, interrupted, readers: probe ? readers : undefined, single: stats(single),
      concurrent: stats(commits.map((c) => c.ms)), retries: commits.reduce((n, c) => n + c.retries, 0) }));
  } finally {
    for (const child of children) child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (process.send && command === 'client') client(root, option);
else if (command === 'interrupt' && /^owner-[A-Za-z0-9]{6}$/.test(basename(root)) &&
  resolve(root) === resolve('.scratch/context-verification', basename(root))) interrupt(root, Number(option));
else await verify(Number(command ?? 1000));

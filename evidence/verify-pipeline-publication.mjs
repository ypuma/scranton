// Exercise a real atomic status publisher and a concurrent project listing.
// Run from the repository root with a trusted source tree as the first argument.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isMainThread, Worker, workerData } from 'node:worker_threads';

const status = seq => seq % 2 ? 'running' : 'succeeded';
const record = seq => JSON.stringify({ status: status(seq), seq, checksum: 3 * seq + 1 }) + '\n';
const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

if (!isMainThread) {
  const { file, count, buffer } = workerData;
  try {
    for (let seq = 1; seq <= count; seq++) {
      fs.writeFileSync(file + '.tmp', record(seq));
      fs.renameSync(file + '.tmp', file);
    }
  } finally { Atomics.store(new Int32Array(buffer), 0, 1); }
} else {
  const [base = '.', size = '18000'] = process.argv.slice(2);
  const count = Number(size);
  assert.ok(Number.isInteger(count) && count >= 100 && count <= 100000);
  const parent = resolve('.scratch/pipeline');
  fs.mkdirSync(parent, { recursive: true });
  const dir = fs.mkdtempSync(join(parent, 'publish-'));
  const chat = { projectId: 'demo', id: 'history' };
  const path = join(dir, 'projects', chat.projectId, 'chats', chat.id, 'pipeline', 'runs', 'abcd1234');
  const file = join(path, 'status.json');
  const source = resolve(base, 'src/core/pipeline-metadata.js');
  const listing = resolve(base, 'src/core/pipeline-listing.js');
  const original = fs.lstatSync;
  const buffer = new SharedArrayBuffer(4), done = new Int32Array(buffer);
  const versions = new Set(), errors = {};
  let worker, reads = 0, detached = 0, invalid = 0, result;
  try {
    Object.assign(process.env, {
      SCRANTON_CREDENTIALS_DIR: join(dir, 'credentials'), PI_CODING_AGENT_DIR: join(dir, 'pi'),
      SCRANTON_FAKE_MODE: '1', SCRANTON_FAKE_SCENARIO: 'happy',
    });
    const { pipelineRows } = await import(pathToFileURL(listing));
    const read = () => [...pipelineRows(dir, chat)][0];
    fs.mkdirSync(path, { recursive: true });
    fs.writeFileSync(file, record(0));
    fs.lstatSync = (name, ...args) => {
      const stat = original(name, ...args);
      if (name === file && stat?.isFile() && Number(stat.nlink) === 0) detached++;
      return stat;
    };
    worker = new Worker(new URL(import.meta.url), { workerData: { file, count, buffer } });
    const closed = once(worker, 'exit');
    await once(worker, 'online');
    const start = performance.now();
    do {
      reads++;
      try {
        const row = read();
        if (!row || !Number.isInteger(row.seq) || row.status !== status(row.seq) || row.checksum !== row.seq * 3 + 1) invalid++;
        else versions.add(row.seq);
      } catch (error) {
        const code = error.status ?? error.code ?? 'unknown';
        errors[code] = (errors[code] ?? 0) + 1;
      }
      assert.ok(performance.now() - start < 120000, 'Publisher did not finish in time');
    } while (Atomics.load(done, 0) === 0);
    assert.equal((await closed)[0], 0);
    result = { metadata: digest(source), listing: digest(listing), count, reads, versions: versions.size,
      detached, errors, invalid, last: read()?.seq, durationMs: Math.round(performance.now() - start) };
  } finally {
    fs.lstatSync = original;
    await worker?.terminate();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(JSON.stringify(result));
  assert.equal(result.last, count);
  assert.ok(result.versions > 1, 'No overlap between writer and reader');
  assert.equal(result.invalid, 0);
  assert.deepEqual(result.errors, {});
}

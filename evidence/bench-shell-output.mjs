// Compare just the shell's output handling, independent of OS pipe buffering.
// Usage: node evidence/bench-shell-output.mjs [source-root] [samples] [case]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { StringDecoder } from 'node:string_decoder';
import { truncate } from '../src/core/tools/truncate.js';

const root = path.resolve(process.argv[2] ?? '.');
const samples = +(process.argv[3] ?? 7);
assert.ok(Number.isInteger(samples) && samples >= 1 && samples <= 99);
const which = process.argv[4];
const cases = {
  quiet: [0, 0],
  typical: [4, 1024],
  chatter: [100000, 4],
  unicode: [10000, 13],
  lines: [2048, 8192],
  pipes: [512, 65536],
  burst: [1, 64 * 1024 * 1024],
};
if (!which) {
  for (const key of ['verify', ...Object.keys(cases)]) {
    const child = spawnSync(process.execPath, [import.meta.filename, root, String(samples), key], { encoding: 'utf8' });
    if (child.status) process.stderr.write(child.stderr.slice(-2000));
    assert.equal(child.status, 0);
    process.stdout.write(child.stdout);
  }
  process.exit(0);
}

const base = path.resolve('.scratch/shell-output');
fs.mkdirSync(base, { recursive: true });
const folder = fs.mkdtempSync(path.join(base, 'sample-'));
const { shell } = await import(pathToFileURL(path.join(root, 'src/core/tools/process.js')));
function run(emit, limits, code = 0) {
  const spawn = () => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
    queueMicrotask(() => {
      emit((stream, buffer) => (stream ? child.stderr : child.stdout).emit('data', buffer));
      child.emit('close', code);
    });
    return child;
  };
  return shell('bash', { command: 'ignored' }, { root: folder, spawn, shells: { bash: { file: 'mock', args: [] } }, env: {}, limits });
}
const digest = createHash('sha256');
async function verify() {
  let seed = 0x712905c4;
  const rand = n => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n);
  const runs = 5000;
  for (let i = 0; i < runs; i++) {
    const limit = { maxLines: rand(40) + 1, maxBytes: rand(301) + 1 };
    const decoders = [new StringDecoder('utf8'), new StringDecoder('utf8')];
    const chunks = [];
    let complete = '';
    for (let n = rand(32); n > 0; n--) {
      const stream = rand(100) > 60 ? 1 : 0;
      const nbytes = rand(7) ? rand(30) : rand(4096);
      const bytes = Buffer.alloc(nbytes, ['\n', 'x', '🔧', 'ä\n½\n', '📁\n42€', 'µ\n\n'][rand(6)]);
      if (rand(3) === 0 && nbytes) for (let j = 0; j < 20; j++) bytes[rand(nbytes)] = rand(256);
      chunks.push([stream, bytes]);
      complete += decoders[stream].write(bytes);
    }
    complete += decoders[0].end() + decoders[1].end();
    const cut = truncate(complete, limit, true), code = rand(8);
    let output = cut.content;
    if (cut.truncated) output += '\n\n[Showing last ' + limit.maxLines + ' lines / ' + limit.maxBytes + ' bytes. Refine command output or raise ctx.limits; full output is not saved.]';
    if (code) output += '\n\nCommand exited with code ' + code;
    const result = await run(send => chunks.forEach(([s, b]) => send(s, b)), limit, code);
    assert.deepEqual(result, { content: output || '(no output)', isError: code !== 0, details: { exitCode: code, truncated: cut.truncated } }, 'fixture ' + i);
    digest.update(JSON.stringify(result));
  }
  return { runs };
}
async function bench() {
  const [chunks, size] = cases[which];
  const bytes = Buffer.alloc(size, which === 'unicode' ? '資料🍎\nñ' : which === 'lines' ? 'a logging line\n' : 'a');
  const emit = send => { for (let n = 0; n < chunks; n++) send(n % 11 === 0, bytes); };
  const expected = await run(emit);
  digest.update(JSON.stringify(expected));
  const times = [];
  for (let j = 0; j < samples; j++) {
    const start = performance.now();
    const outcome = await run(emit);
    times.push(performance.now() - start);
    assert.deepEqual(outcome, expected);
  }
  return { chunks, size, samples, ms: +times.sort((a,b) => a - b)[times.length >> 1].toFixed(3) };
}
try {
  const result = which === 'verify' ? await verify() : await bench();
  console.log(JSON.stringify({ which, ...result, peakKiB: process.resourceUsage().maxRSS, hash: digest.digest('hex') }));
} finally {
  fs.rmSync(folder, { recursive: true, force: true });
}

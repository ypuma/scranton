// Node 24, from the checkout. The optional argument points at a different
// source or app tree. --no-index exercises the same reader with cold scans.
// --full also traverses the largest fixture, which can read >800 GiB per case.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const source = resolve(args.find(v => !v.startsWith('--')) || '.', 'src/core/tools');
const samples = Number(process.env.SAMPLES || 9);
const sizes = (process.env.SIZES_KIB || '100,10240,204800').split(',').map(Number);
const base = resolve('.scratch/read-pages');
const hash = () => createHash('sha256');
const ms = n => Number(n.toFixed(3));
const metrics = values => {
  const sorted = values.slice().sort((a, b) => a - b);
  const at = p => ms(sorted[Math.ceil(values.length * p) - 1]);
  return { n: sorted.length, median: at(0.5), p95: at(0.95), max: at(1) };
};

function generate(file, size, width) {
  const fd = fs.openSync(file, 'wx');
  try {
    const data = Buffer.alloc(Math.min(size, 1024 * 1024), 'a');
    if (width) for (let at = 0; at < data.length; at += width) {
      data.write(String(at / width).padStart(6, '0') + ' α', at);
      data[at + width - 1] = 10;
    }
    for (let from = 0; from < size; from += data.length) {
      data.write(String(from / data.length).padStart(6, '0'), width ? 12 : 0);
      fs.writeFileSync(fd, data.subarray(0, Math.min(data.length, size - from)));
    }
  } finally { fs.closeSync(fd); }
}

async function measure(root, size, width) {
  const load = name => import(pathToFileURL(join(source, name + '.js')));
  const { runTool, toolDefinitions } = await load('index');
  const pages = !!toolDefinitions(['read'])[0].parameters.properties.byteOffset;
  const indexed = !args.includes('--no-index') && fs.existsSync(join(source, 'read-index.js'));
  const api = indexed && await load('read-index');
  // Simulate a file older than the freshness window without sleeping between cases.
  const context = () => ({ root, allow: ['read'], readIndex: indexed && api.createReadIndex({ now: () => Date.now() + 5000 }) });
  const result = { size, width, pages, indexed };
  const path = 'example.txt';
  generate(join(root, path), size, width);
  const open = fs.promises.open;
  let bytes = 0;
  fs.promises.open = async (...argv) => {
    const handle = await open(...argv);
    const read = handle.read.bind(handle);
    handle.read = async (...params) => {
      const completed = await read(...params);
      bytes += completed.bytesRead;
      return completed;
    };
    return handle;
  };
  const run = async (ctx, input) => {
    bytes = 0;
    const start = performance.now();
    const page = await runTool('read', { path, ...input }, ctx);
    const duration = performance.now() - start;
    assert.ok(!page.isError, page.content.slice(-125));
    if (page.details.observed) page.details.observed.path = path;
    return { page, duration, bytes };
  };
  const head = width || !pages ? {} : { byteOffset: 0 };
  const at = n => width ? { offset: 1 + Math.floor(size / width * n) } : { byteOffset: Math.floor(size * n) };
  const supports = width || pages;
  const checksum = hash(), latencies = { cold: [], deep: [], writer: [] }, readBytes = { cold: [], deep: [], writer: [] };
  const request = async (label, ctx, input) => {
    const row = await run(ctx, input);
    latencies[label].push(row.duration);
    readBytes[label].push(row.bytes);
    checksum.update(JSON.stringify(row.page));
    if (label !== 'deep') assert.equal(row.bytes, size);
    if (label === 'writer') assert.equal(row.page.details.observed.digest.length, 64);
  };
  for (let i = 0; i < samples; i++) {
    const ctx = context();
    await request('cold', ctx, head);
    if (!supports) continue;
    await request('deep', ctx, at([0.75, 0.875, 0.9375][i % 3]));
    await request('writer', { ...ctx, allow: ['read', 'write'], reads: new Map() }, at(0.8));
  }
  for (const [label, rows] of Object.entries(latencies)) {
    if (rows.length) result[label] = { ms: metrics(rows), bytes: metrics(readBytes[label]) };
  }
  result.sampleSha256 = checksum.digest('hex');
  if (supports && (size <= 10 * 1024 * 1024 || args.includes('--full') ||
    indexed && ['linux', 'darwin'].includes(process.platform) && result.deep.bytes.median < size)) {
    const ctx = context(), sha = hash(), times = [];
    let read = 0, position = 0;
    while (position < size) {
      const input = width ? { offset: 1 + position / width } : { byteOffset: position };
      const row = await run(ctx, input);
      sha.update(JSON.stringify(row.page));
      const part = row.page.details.truncation;
      const advance = width ? part.outputLines * width : part.outputBytes;
      assert.ok(advance > 0);
      position += advance;
      times.push(row.duration);
      read += row.bytes;
    }
    assert.equal(position, size);
    result.walk = { calls: times.length, read, ms: ms(times.reduce((a, b) => a + b, 0)), pageMs: metrics(times), sha256: sha.digest('hex') };
  }
  result.peakMiB = ms(process.resourceUsage().maxRSS / 1024);
  return result;
}

if (args.includes('--case')) {
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(join(base, 'bench-'));
  try {
    const row = await measure(root, Number(process.env.CASE_SIZE), Number(process.env.CASE_WIDTH));
    console.log(JSON.stringify(row));
  } finally { fs.rmSync(root, { force: true, recursive: true }); }
} else {
  assert.ok(Number.isInteger(samples) && samples > 0);
  const results = [];
  for (const kib of sizes) for (const width of [128, 0]) {
    assert.ok(Number.isSafeInteger(kib) && kib > 0);
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...args, '--case'], {
      env: { ...process.env, CASE_SIZE: String(kib * 1024), CASE_WIDTH: String(width) }, encoding: 'utf8',
    });
    assert.equal(child.status, 0, child.stderr);
    results.push(JSON.parse(child.stdout));
    console.error(kib + ' KiB, ' + (width ? 'lines' : 'single line') + ' done');
  }
  console.log(JSON.stringify({ node: process.version, os: process.platform, arch: process.arch, samples, results }, null, 2));
}

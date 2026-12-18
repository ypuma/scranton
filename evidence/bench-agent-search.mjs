// Compare project search on one synthetic tree. Each case gets a fresh Node
// process. Report first use separately. OS cache state is not controlled.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const repo = path.resolve(import.meta.dirname, '..');
const size = Number(process.argv[2] ?? 5000), samples = Number(process.argv[3] ?? 5);
const source = path.resolve(process.argv[4] || repo), tools = path.resolve(process.argv[5] || source);
const benchmark = path.join(repo, '.scratch/search-benchmark');
const cases = {
  'find-rare': ['find', { pattern: '**/*Probe.swift' }],
  'find-all': ['find', { pattern: '**/*.swift' }],
  'grep-rare': ['grep', { pattern: 'RareProbe' }],
  'grep-all': ['grep', { pattern: 'func ', limit: 50 }],
  'grep-absent': ['grep', { pattern: 'missingIdentifier' }],
  'grep-ignore': ['grep', { pattern: 'RareProbe', glob: '*.swift' }],
  'grep-long': ['grep', { pattern: 'Needle', path: 'line.txt' }],
  'list-all': ['ls', { path: 'many' }],
};
assert.ok(Number.isInteger(size) && size >= 500 && size <= 100000);
assert.ok(Number.isInteger(samples) && samples > 0 && samples <= 100);
const ms = n => +n.toFixed(2);
const quantile = (values, q) => values.toSorted((a, b) => a - b)[Math.ceil(values.length * q) - 1];

async function measure(dir, kind, scenario) {
  const load = (root, name) => import(pathToFileURL(path.join(root, 'src/core/tools', name + '.js')));
  const { runTool } = await load(source, 'index');
  const { resolveBinaries } = await load(tools, 'binaries');
  const [name, args] = cases[scenario];
  const binaries = kind === 'worker' ? {} : resolveBinaries();
  if (kind === 'external') assert.ok(name === 'grep' ? binaries.rg : binaries.fd);
  const root = path.join(dir, scenario === 'grep-long' ? 'text' : 'project');
  const ctx = { root, binaries, allow: [name], limits: { grepTimeoutMs: 30000 } };
  const elapsed = [], stalls = [];
  let digest, bad, bytes, missed, partial;
  for (let i = 0; i <= samples; i++) {
    await delay(5);
    let last = performance.now(), peak = 0;
    const tick = () => { const now = performance.now(); peak = Math.max(peak, now - last); last = now; };
    const timer = setInterval(tick, 2);
    const start = performance.now();
    const result = await runTool(name, args, ctx);
    elapsed.push(ms(performance.now() - start));
    tick();
    clearInterval(timer);
    stalls.push(ms(peak));
    const hash = createHash('sha256').update(result.content).digest('hex');
    if (digest) assert.equal(digest, hash, 'results changed between calls');
    digest = hash;
    bytes = Buffer.byteLength(result.content);
    bad = result.isError;
    partial = result.details.incomplete ?? false;
    missed = scenario === 'grep-long' ? !result.content.split('\n')[0].includes('Needle') : result.content.includes('.build/');
  }
  const warm = elapsed.slice(1);
  console.log(JSON.stringify({ kind, scenario, size, samples, first: elapsed[0], median: quantile(warm, .5),
    p95: quantile(warm, .95), maxStall: Math.max(...stalls), peakMiB: ms(process.resourceUsage().maxRSS / 1024),
    bytes, digest, bad, missed, partial, elapsed }));
}
function populate(dir) {
  const root = path.join(dir, 'project');
  for (const name of ['many', '.build/checkouts', 'Sources']) fs.mkdirSync(path.join(root, name), { recursive: true });
  fs.writeFileSync(path.join(root, '.gitignore'), '.build/\n');
  for (let i = 0; i < size; i++) {
    const group = i % 5 === 0 ? 'many' : 'Sources/Module' + String(Math.floor(i / 200)).padStart(4, '0');
    if (i % 200 === 1) fs.mkdirSync(path.join(root, group));
    const id = 'F' + String(i).padStart(6, '0');
    const symbol = id + (i % 499 === 0 ? 'RareProbe' : 'Sample');
    fs.writeFileSync(path.join(root, group, symbol + '.swift'), 'func ' + symbol + '() -> Int { ' + i + ' }\n');
    if (i % 10 === 0) fs.writeFileSync(path.join(root, '.build/checkouts', id + '.swift'), 'func RareProbe() {}\n');
  }
  fs.mkdirSync(path.join(dir, 'text'));
  fs.writeFileSync(path.join(dir, 'text', 'line.txt'), 'a'.repeat(24 * 1024 ** 2) + 'Needle\nSecond Needle\n');
}

if (process.argv[6] === '--one') {
  await measure(process.argv[7], process.argv[8], process.argv[9]);
} else {
  fs.mkdirSync(benchmark, { recursive: true });
  const dir = fs.mkdtempSync(path.join(benchmark, 'project-'));
  try {
    populate(dir);
    const filter = new RegExp(process.argv[6] || '.');
    for (const scenario of Object.keys(cases)) {
      for (const backend of scenario === 'list-all' ? ['list'] : ['external', 'worker']) {
        if (!filter.test(backend + '/' + scenario)) continue;
        const args = [import.meta.filename, size, samples, source, tools, '--one', dir, backend, scenario];
        const data = execFileSync(process.execPath, args, { encoding: 'utf8', timeout: 600000 });
        process.stdout.write(data);
      }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

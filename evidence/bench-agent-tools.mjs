// Compare snapshots by running this same script from each source tree on the same host.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { runTool } from '../src/core/tools/index.js';
import { resolveBinaries } from '../src/core/tools/binaries.js';

const samples = 7, cases = ['read-small', 'read-slice', 'edit', 'grep-native'];
if (resolveBinaries().rg) cases.push('grep-rg', 'grep-rare', 'grep-empty', 'grep-tree');
const chosen = process.argv[2];
if (!chosen) {
  const script = fileURLToPath(import.meta.url);
  const runs = cases.map(name => JSON.parse(execFileSync(process.execPath, [script, name], { encoding: 'utf8' })));
  console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, samples, runs }, null, 2));
} else {
  assert.ok(cases.includes(chosen));
  const base = path.resolve('.scratch/tool-benchmark');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, chosen + '-'));
  try {
    const file = 'fixture.txt', target = path.join(root, file);
    const line = '0123456789abcdef'.repeat(3) + ' MATCH regular\r\n';
    const rows = { 'read-small': 32, 'read-slice': 262144, 'edit': 32768, 'grep-native': 16384, 'grep-rg': 4096, 'grep-rare': 4096, 'grep-empty': 4096, 'grep-tree': 32 }[chosen];
    fs.writeFileSync(target, line.repeat(rows) + 'first: v1');
    const files = chosen === 'grep-tree' ? 100 : 1;
    for (let i = 1; i < files; i++) fs.copyFileSync(target, path.join(root, 'sample-' + i + '.txt'));
    const size = fs.statSync(target).size * files;
    const search = { pattern: chosen === 'grep-empty' ? 'ABSENT' : ['grep-tree', 'grep-rare'].includes(chosen) ? 'first' : 'MATCH',
      path: chosen === 'grep-tree' ? '.' : file, limit: chosen === 'grep-tree' ? files : 6, context: chosen === 'grep-tree' ? 0 : 2 };
    const batch = chosen === 'read-small' ? 100 : 1;
    const ctx = { root, allow: ['read', 'edit', 'grep'], ...(chosen === 'grep-native' ? { binaries: {} } : {}) };
    const elapsed = [], checksum = createHash('sha256'), body = createHash('sha256');
    for (let i = 0; i <= samples; i++) {
      const start = performance.now();
      for (let n = 0; n < batch; n++) {
        const result = chosen === 'edit' ? await runTool('edit', {
          path: file, oldText: i % 2 ? 'first: v2' : 'first: v1', newText: i % 2 ? 'first: v1' : 'first: v2',
        }, ctx) : chosen.startsWith('grep') ? await runTool('grep', search, ctx)
          : await runTool('read', { path: file, offset: Math.floor(rows / 2), limit: 8 }, ctx);
        assert.equal(result.isError, false, result.content);
        if (chosen.startsWith('read')) assert.ok(result.content.startsWith(line));
        else if (chosen === 'grep-empty') assert.equal(result.content, 'No matches found');
        else if (search.pattern === 'first') assert.equal(result.content.match(/first: v1/g)?.length, files);
        else if (chosen.startsWith('grep')) assert.ok(result.content.includes('6 matches limit'));
        checksum.update(result.content);
        // Keep the full receipt hash and compare the fixture's rows separately
        // so improvements in the trailing instruction remain observable.
        body.update(chosen.startsWith('grep') ? result.content.split('\n\n[')[0] : result.content);
        if (chosen === 'edit') for (const hash of [body, checksum]) hash.update(result.details.files[0].after);
      }
      if (i) elapsed.push(performance.now() - start);
    }
    const sorted = elapsed.toSorted((a, b) => a - b);
    if (chosen === 'edit') assert.equal(fs.readFileSync(target, 'utf8'), line.repeat(rows) + 'first: v1');
    console.log(JSON.stringify({ name: chosen, size, batch, medianMs: +sorted[3].toFixed(2), peakKiB: process.resourceUsage().maxRSS,
      elapsedMs: elapsed.map(n => +n.toFixed(2)), checksum: checksum.digest('hex'), body: body.digest('hex') }));
  } finally { fs.rmSync(root, { force: true, recursive: true }); }
}

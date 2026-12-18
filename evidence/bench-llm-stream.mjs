// Offline measurement of the provider-independent block/event path. No network or durable writes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PerformanceObserver } from 'node:perf_hooks';
import { setImmediate } from 'node:timers/promises';

const { values } = parseArgs({ options: {
  root: { type: 'string', default: '.' }, samples: { type: 'string', default: '7' },
  sizes: { type: 'string', default: '10,50,200' }, widths: { type: 'string', default: '4,16' }
} });
const { createScriptedProvider } = await import(pathToFileURL(resolve(values.root, 'src/core/llm/scripted.js')));
const samples = Number(values.samples), sizes = values.sizes.split(',').map(Number), widths = values.widths.split(',').map(Number);
assert.ok([samples, ...sizes, ...widths].every(n => Number.isSafeInteger(n) && n > 0));
const model = { provider: 'offline', id: 'fixture', cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } };
const tool = content => ({ type: 'toolCall', id: 'tool-1', name: 'write', arguments: { path: 'example', content } });
const signed = { type: 'thinking', thinking: 'draft', providerItem: { id: 'reason', type: 'reasoning',
  encrypted_content: 's'.repeat(8192), summary: [{ type: 'summary_text', text: 'draft' }] } };
const rows = [];
let gc = [];
const observer = new PerformanceObserver(list => { gc.push(...list.getEntries()); });
observer.observe({ entryTypes: ['gc'] });
function quantiles(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  return Object.fromEntries([50, 95].map(p => ['p' + p, +sorted[Math.ceil(p * sorted.length / 100) - 1].toFixed(3)]));
}
async function run(kind, kib, width, check = false) {
  const raw = 'abcd'.repeat(kib * 256), text = { type: 'text', text: raw };
  const content = kind === 'tool' ? [tool(raw)] : kind === 'mixed' ? [signed, tool('a'.repeat(2048)), text] : [text];
  const stream = createScriptedProvider([{ content, chunkSize: width }]).stream(model, { messages: [] });
  const digest = check ? createHash('sha256') : null;
  let events = 0, chars = 0;
  gc = [];
  const cpu = process.cpuUsage(), start = performance.now();
  if (kind !== 'drain') {
    for await (const event of stream) {
      events++;
      if (event.type === 'text_delta') {
        chars += event.delta.length;
        assert.equal(event.partial.content[event.contentIndex].text.length, chars);
      }
      digest?.update(JSON.stringify(event));
    }
  }
  const result = await stream.result();
  const elapsed = performance.now() - start, used = process.cpuUsage(cpu);
  await setImmediate();
  await setImmediate();
  assert.deepEqual(result.content, content);
  assert.equal(result.stopReason, kind === 'mixed' || kind === 'tool' ? 'toolUse' : 'stop');
  if (kind === 'mixed' || kind === 'text') assert.equal(chars, raw.length);
  return { events, elapsed, cpu: (used.user + used.system) / 1000,
    gc: gc.filter(e => e.startTime >= start && e.startTime < start + elapsed).length,
    digest: digest?.update(JSON.stringify(result)).digest('hex') };
}

for (const kind of ['text', 'mixed', 'tool', 'drain']) {
  const { digest } = await run(kind, 2, 4, true);
  for (const width of widths) for (const kib of sizes) {
    await run(kind, kib, width);
    const runs = [];
    for (let i = 0; i < samples; i++) runs.push(await run(kind, kib, width));
    const { events } = runs[0];
    assert.ok(runs.every(r => r.events === events));
    rows.push({ kind, kib, width, events, parity2KiB: digest, wallMs: quantiles(runs.map(r => r.elapsed)),
      cpuMs: quantiles(runs.map(r => r.cpu)), collections: quantiles(runs.map(r => r.gc)), runs });
  }
}
observer.disconnect();
console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, samples, rows }, null, 2));

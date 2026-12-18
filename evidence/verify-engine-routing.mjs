// Compare offline selectors against one labelled JSON array. Use the same
// prompts for each revision. Never starts an engine or consults a provider.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [cases, ...versions] = process.argv.slice(2);
assert.ok(cases, 'Pass a file of [{ text, engine, lang? }] and optional label=module.js revisions');
const bytes = fs.readFileSync(cases, 'utf8');
const prompts = JSON.parse(bytes.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
assert.ok(Array.isArray(prompts) && prompts.length);
const hash = input => createHash('sha256').update(input).digest('hex');
const rows = prompts.map(({ text, engine, lang = 'other' }) => {
  assert.ok(['team', 'pipeline'].includes(engine) && typeof text === 'string' && text.trim());
  return { text, engine, lang, choices: {} };
});
assert.equal(new Set(rows.map(r => r.text)).size, rows.length, 'Duplicate prompts');
const summary = {};
for (const spec of [...versions, 'current=' + path.resolve(import.meta.dirname, '../visualizer/public/js/engine-selection.js')]) {
  const split = spec.indexOf('=');
  const label = spec.slice(0, split);
  assert.ok(split > 0 && /^[a-z][a-z0-9-]*$/i.test(label) && !Object.hasOwn(summary, label));
  const module = path.resolve(spec.slice(split + 1));
  const { engineDecision, engineHint, routeDecision } = await import(pathToFileURL(module));
  let correct = 0;
  const languages = new Map(), misses = [];
  for (const [index, row] of rows.entries()) {
    let calls = 0;
    const { engine, reason } = await routeDecision(row.text, () => { calls++; return true; });
    assert.equal(calls, Number(engine === 'pipeline'));
    assert.equal(engineDecision(row.text, true).engine, engine);
    assert.ok(engineHint(row.text, true).toLowerCase().startsWith(engine));
    assert.ok(reason);
    assert.equal((await routeDecision(row.text, () => false)).engine, 'team');
    row.choices[label] = engine;
    if (!languages.has(row.lang)) languages.set(row.lang, { team: [0, 0], pipeline: [0, 0] });
    const counts = languages.get(row.lang)[row.engine];
    counts[1]++;
    if (engine === row.engine) { counts[0]++; correct++; }
    else misses.push(index);
  }
  summary[label] = { hash: hash(fs.readFileSync(module)), correct, languages: Object.fromEntries(languages), misses };
}
for (const [label, report] of Object.entries(summary)) {
  const gains = rows.filter(r => r.engine === r.choices.current && r.engine !== r.choices[label]).length;
  const losses = rows.filter(r => r.engine !== r.choices.current && r.engine === r.choices[label]).length;
  report.currentVsThis = { gains, losses };
}
console.log(JSON.stringify({ node: process.version, corpus: hash(bytes), total: rows.length, summary, rows }, null, 2));

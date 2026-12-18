import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

const base = path.resolve('.scratch/agent-tests');
function child(dir, phase, mode) {
  return new Promise((resolve, reject) => {
    const process = spawn(globalThis.process.execPath, ['test/core/agent/crash-child.js', dir, phase, mode], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    process.stdout.on('data', v => { output += v; }); process.stderr.on('data', v => { output += v; });
    process.on('error', reject); process.on('close', code => resolve({ code, output }));
  });
}
for (const mode of ['file', 'shell']) test(`hard crash recovery: ${mode === 'shell' ? 'at-most-once interrupted command' : 'completed LLM and tool are not rerun'}`, async t => {
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'crash-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const first = await child(dir, 'crash', mode); assert.equal(first.code, 77, first.output);
  if (mode === 'file') await fs.writeFile(path.join(dir, 'target.txt'), 'sentinel');
  const second = await child(dir, 'recover', mode); assert.equal(second.code, 0, second.output);
  const calls = (await fs.readFile(path.join(dir, 'calls.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(calls.length, 2, 'first LLM checkpoint replayed, only final request newly executed');
  const history = JSON.parse(await fs.readFile(path.join(dir, 'history.json')));
  assert.deepEqual(calls[1].messages, history.slice(0, -1), 'model sees the exact reconstructed checkpoint conversation');
  assert.equal(history.length, 4); assert.equal(history.at(-1).content[0].text, 'Recovered [TASK_COMPLETE]');
  assert.equal((await fs.readFile(path.join(dir, 'tools.jsonl'), 'utf8')).trim().split('\n').length, 1, 'tool-start callback not duplicated');
  assert.equal((await fs.readFile(path.join(dir, 'assistant.jsonl'), 'utf8')).trim().split('\n').length, 2, 'checkpointed assistant callbacks not duplicated');
  const result = JSON.parse(await fs.readFile(path.join(dir, 'result.json'))); assert.equal(result.keyword, 'TASK_COMPLETE'); assert.equal(result.sessionId, 'stable');
  if (mode === 'file') assert.equal(await fs.readFile(path.join(dir, 'target.txt'), 'utf8'), 'sentinel', 'committed write is not replayed');
  else {
    assert.equal(await fs.readFile(path.join(dir, 'spawn.txt'), 'utf8'), 'spawn\n');
    assert.equal(history[2].isError, true); assert.match(history[2].content, /interrupted.*outcome is unknown/);
  }
});

for (const mode of ['edit-before', 'edit-after', 'edit-conflict', 'write-before', 'write-after', 'write-conflict']) {
  test('guarded mutation crash at rename: ' + mode, async t => {
    await fs.mkdir(base, { recursive: true });
    const dir = await fs.mkdtemp(path.join(base, 'guard-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const target = path.join(dir, 'target.txt');
    const edit = mode.startsWith('edit'), conflict = mode.endsWith('conflict');
    if (edit) await fs.writeFile(target, 'first');
    const first = await child(dir, 'crash', mode);
    assert.equal(first.code, 77, first.output);
    if (conflict) await fs.writeFile(target, 'first\nowner change');
    const second = await child(dir, 'recover', mode);
    assert.equal(second.code, 0, second.output);
    const history = JSON.parse(await fs.readFile(path.join(dir, 'history.json')));
    assert.equal(await fs.readFile(target, 'utf8'), conflict ? 'first\nowner change' : edit ? 'first\nsecond' : 'first');
    assert.equal(history[2].isError, conflict);
    assert.deepEqual((await fs.readdir(dir)).filter(n => n.startsWith('target.txt.') || n.endsWith('.tmp')), []);
    if (conflict) assert.match(history[2].content, /changed.*not.*repeat/i);
    assert.equal((await fs.readFile(path.join(dir, 'tools.jsonl'), 'utf8')).trim().split('\n').length, 1);
    assert.equal((await fs.readFile(path.join(dir, 'calls.jsonl'), 'utf8')).trim().split('\n').length, 2);
  });
}

test('after a hard exit, recovery lets the model inspect before another effect in the same response', async t => {
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'batch-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'inspect.txt'), 'known state');
  const first = await child(dir, 'crash', 'batch');
  assert.equal(first.code, 77, first.output);
  const second = await child(dir, 'recover', 'batch');
  assert.equal(second.code, 0, second.output);
  assert.equal(await fs.readFile(path.join(dir, 'spawn.txt'), 'utf8'), 'spawn\n');
  await assert.rejects(fs.stat(path.join(dir, 'unexpected')), { code: 'ENOENT' });
  const starts = (await fs.readFile(path.join(dir, 'tools.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(starts.map(s => s.tool), [process.platform === 'win32' ? 'powershell' : 'bash', 'read']);
  const history = JSON.parse(await fs.readFile(path.join(dir, 'history.json')));
  const results = history.filter(m => m.role === 'toolResult');
  assert.deepEqual(results.map(r => r.toolCallId), ['one', 'two', 'three', 'four']);
  assert.deepEqual(results.map(r => r.isError), [true, true, false, true]);
  assert.match(results[0].content, /outcome is unknown/);
  assert.match(results[2].content, /known state/);
  for (const r of [results[1], results[3]]) assert.match(r.content, /not executed.*earlier/i);
  const calls = (await fs.readFile(path.join(dir, 'calls.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls[1].messages, history.slice(0, -1));
});

test('scripted recovery continues at the durable turn after an abrupt process exit', async t => {
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'script-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const first = await child(dir, 'crash', 'scripted');
  assert.equal(first.code, 77, first.output);
  const resumed = await child(dir, 'recover', 'scripted');
  assert.equal(resumed.code, 0, resumed.output);
  const history = JSON.parse(await fs.readFile(path.join(dir, 'history.json')));
  assert.deepEqual(history.map(m => m.role), ['user', 'assistant', 'toolResult', 'assistant']);
  assert.equal(history[2].toolName, 'ls');
  assert.match(JSON.stringify(history.at(-1)), /PLAN_READY/);
  assert.equal((await fs.readFile(path.join(dir, 'tools.jsonl'), 'utf8')).trim().split('\n').length, 1);
});

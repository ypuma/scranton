// Explore every response path for one bounded model turn. Each prefix goes
// through the real dispatcher and a local SQLite workflow. No external model.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createDurableRuntime } from '../src/core/durable/index.js';
import { startAgent, readAgentHistory } from '../src/core/agent/index.js';
import { SUMMARIZATION_PROMPT } from '../src/core/agent/compaction.js';
import { createScriptedProvider, getModel } from '../src/core/llm/index.js';

const base = resolve('.scratch/context-turns');
await mkdir(base, { recursive: true });
const root = await mkdtemp(join(base, 'paths-'));
const runtime = await createDurableRuntime({ databasePath: join(root, 'db.sqlite'),
  markerDir: join(root, 'markers'), executorId: 'offline', appVersion: 'context', env: {} });
const model = getModel('openai', 'gpt-4o');
const result = { paths: 0, succeeded: 0, failed: 0, writes: 0, recovered: 0, requests: 0, maxRequests: 0 };
const done = { text: 'Ready [TASK_COMPLETE]' };
const read = { toolCalls: [{ id: 'see', name: 'read', arguments: { path: 'input' } }] };
const put = value => ({ toolCalls: [{ id: value, name: 'write', arguments: { path: 'out', content: value } }] });
const overflow = { error: { code: 'CONTEXT_WINDOW_EXCEEDED', status: 413 } };
const refused = { error: { status: 401 } };
const summary = { text: 'Short checkpoint.' };
const cutoff = { ...put('forbidden'), stopReason: 'length' };
const options = {
  main: { done, write: put('accepted'), overflow, cutoff, refused },
  summary: { summary, invalid: put('forbidden'), overflow, refused },
  plain: { summary, invalid: put('forbidden'), overflow, refused },
};

async function exercise(high, prefix, pending) {
  const submitted = [], observed = [], path = [];
  let charged = 0, inputs = 0, completed, requests = 0;
  const llm = { stream(current, context, opts) {
    requests++;
    if (requests > 12) throw Error('Request bound exceeded');
    const end = context.messages.at(-1).content;
    let reply = read;
    if (requests > 1) {
      if (completed) reply = done;
      else {
        const kind = end === SUMMARIZATION_PROMPT ? 'summary' :
          String(end).includes('Plain text only, no tools') ? 'plain' : 'main';
        const [first, ...others] = Object.keys(options[kind]);
        if (path.length >= prefix.length) for (const choice of others) pending.push([...path, [kind, choice]]);
        const [expected, key] = prefix[path.length] ?? [kind, first];
        if (expected !== kind) throw Error('Unstable prefix');
        path.push([kind, key]);
        reply = options[kind][key];
        if (kind === 'main' && (key === 'done' || key === 'write')) completed = key;
      }
    }
    const input = (requests === 1 && high || reply === cutoff) ? 7000 : 25;
    inputs += input;
    return createScriptedProvider([{ ...reply, usage: { input, output: 1 } }]).stream(current, context, opts);
  } };
  const id = 'context-' + result.paths;
  const settings = { runtime, cwd: root, hiveDir: root, model, llm, runId: id, workflowId: id,
    agentId: 'dwight', message: 'Inspect the file.', agentConfig: { tools: ['read', 'write'] },
    maxTurns: 3, compactTokenLimit: 5000, onTool: data => submitted.push(data.tool),
    onUsage: ({ usage }) => { charged += usage.input; }, onAssistantMessage: text => observed.push(text) };
  const out = await startAgent(settings).done;
  const signature = path.map(p => p.join('.')).join(' ');
  const trace = [high, signature, out.failure?.message].join(' ');
  assert.deepEqual(path.slice(0, prefix.length), prefix, trace);
  assert.ok(requests <= 12, trace);
  assert.equal(out.ok, Boolean(completed), trace);
  if (out.ok) assert.equal(out.keyword, 'TASK_COMPLETE', trace);
  assert.equal(charged, inputs, trace);
  assert.equal(out.usage.input, inputs, trace);
  assert.equal(out.usage.output, requests, trace);
  assert.ok(!observed.join('').includes(summary.text), trace);
  assert.deepEqual(submitted, completed === 'write' ? ['read', 'write'] : ['read'], trace);
  const history = await readAgentHistory(runtime, id);
  assert.doesNotMatch(JSON.stringify(history), /forbidden/, trace);
  const destination = join(root, 'out');
  if (completed === 'write') {
    assert.equal(await readFile(destination, 'utf8'), 'accepted', trace);
    await rm(destination);
    result.writes++;
  } else await assert.rejects(readFile(destination), { code: 'ENOENT' });
  assert.deepEqual(await startAgent(settings).done, out, trace);
  assert.equal(charged, inputs, trace);
  if (signature.includes('summary.invalid main.overflow plain.summary main.') && completed) result.recovered++;
  result.paths++;
  result[out.ok ? 'succeeded' : 'failed']++;
  result.requests += requests;
  result.maxRequests = Math.max(result.maxRequests, requests);
}

try {
  await writeFile(join(root, 'input'), 'check');
  for (const high of [false, true]) {
    const pending = [[]];
    while (pending.length) await exercise(high, pending.pop(), pending);
  }
  console.log(JSON.stringify(result));
  assert.ok(result.succeeded && result.failed && result.writes && result.recovered);
} finally {
  await runtime.shutdown();
  await rm(root, { recursive: true, force: true });
}

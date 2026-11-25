import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { workspaceOverview } from '../../../src/core/agent/overview.js';
import { createDurableRuntime } from '../../../src/core/durable/index.js';
import { createScriptedProvider, getModel } from '../../../src/core/llm/index.js';
import { startAgent, readAgentHistory } from '../../../src/core/agent/index.js';

const base = path.resolve('.scratch/agent-tests');
function workspace(t) {
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'overview-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (name) => { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), 'x'); };
  return { dir, put };
}

test('overview lists project files and skips internal, private and linked entries', (t) => {
  const w = workspace(t);
  for (const name of ['hello.js', 'test/hello.test.js', '.scranton-sandbox-owned', '.git/HEAD', 'node_modules/x/index.js', '.env']) w.put(name);
  fs.mkdirSync(path.join(w.dir, 'outside-target')); fs.writeFileSync(path.join(w.dir, 'outside-target', 'secret.txt'), 'x');
  fs.symlinkSync(path.join(w.dir, 'outside-target'), path.join(w.dir, 'linked'));
  const text = workspaceOverview(w.dir);
  assert.match(text, /no \/workspace prefix/);
  assert.match(text, /^- hello\.js$/m); assert.match(text, /^- test\/hello\.test\.js$/m); assert.match(text, /^- outside-target\/secret\.txt$/m);
  assert.doesNotMatch(text, /sandbox-owned|\.git|node_modules|\.env|linked/);
});

test('only private checkouts are told that git is unavailable', (t) => {
  const shared = workspace(t); shared.put('a.js');
  assert.doesNotMatch(workspaceOverview(shared.dir), /Git is not available/);
  const isolated = workspace(t); isolated.put('a.js'); isolated.put('.scranton-sandbox-owned');
  assert.match(workspaceOverview(isolated.dir), /Git is not available in this private checkout/);
  assert.doesNotMatch(workspaceOverview(isolated.dir), /^- \.scranton-sandbox-owned$/m);
});

test('overview is bounded and says when it is cut', (t) => {
  const w = workspace(t);
  for (let i = 0; i < 230; i++) w.put(`f${String(i).padStart(3, '0')}.txt`);
  const text = workspaceOverview(w.dir);
  assert.equal(text.split('\n').filter((l) => l.startsWith('- f')).length, 200);
  assert.match(text, /\.\.\. and 30 more/);
  assert.match(workspaceOverview(workspace(t).dir), /no project files yet/);
});

test('a fresh agent message carries the overview; a continued conversation does not get another', async (t) => {
  const w = workspace(t); w.put('hello.js');
  const runtime = await createDurableRuntime({ databasePath: path.join(w.dir, '.git', 'db.sqlite'), markerDir: path.join(w.dir, '.git', 'markers'), executorId: 'test', appVersion: 'test', env: {} });
  t.after(() => runtime.shutdown());
  const seen = [];
  const scripted = createScriptedProvider([{ text: '[TASK_COMPLETE]' }, { text: '[TASK_COMPLETE]' }]);
  const llm = { stream(model, context, options) { seen.push(context.messages[0]); return scripted.stream(model, context, options); } };
  const common = { runtime, llm, model: getModel('openai', 'gpt-4o'), cwd: w.dir, hiveDir: w.dir, agentId: 'dwight', runId: 'r1', agentConfig: { tools: ['read'], keywords: ['TASK_COMPLETE'] } };
  const first = startAgent({ ...common, instanceId: 'one', message: 'Do the task' });
  const firstResult = await first.done; assert.equal(firstResult.ok, true, JSON.stringify(firstResult.failure ?? firstResult).slice(0, 400));
  const opening = typeof seen[0].content === 'string' ? seen[0].content : seen[0].content.map((b) => b.text).join('');
  assert.match(opening, /Project files.*\n- hello\.js/s); assert.match(opening, /Do the task$/);
  const history = await readAgentHistory(runtime, first.workflowId);
  const again = startAgent({ ...common, instanceId: 'two', messages: [...history, { role: 'user', content: 'Continue' }] });
  assert.equal((await again.done).ok, true);
  const continued = JSON.stringify(seen.at(-1));
  assert.equal(continued.match(/Project files/g)?.length ?? 0, 1, 'the original overview stays, no second one is added');
});

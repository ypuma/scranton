// Real supervisor, private credential store, Python engine and two loopback
// HTTP fixtures. The synthetic answers and keys never leave this machine.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { desktopEnv } from './mac-bundle.mjs';

const repo = path.resolve(import.meta.dirname, '..');
const bundle = process.argv[2] && fs.realpathSync(process.argv[2]);
if (bundle) assert.equal(fs.realpathSync(process.execPath), path.join(bundle, 'Contents/MacOS/scranton-node'));
const root = bundle ? path.join(bundle, 'Contents/Resources/app') : repo;
const parent = path.join(repo, '.scratch/pipeline');
fs.mkdirSync(parent, { recursive: true });
const folder = fs.mkdtempSync(path.join(parent, 'provider-check-'));
for (const name of Object.keys(process.env)) {
  if (!/^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|LANG|LC_ALL)$/i.test(name)) delete process.env[name];
}
for (const key of ['HOME', 'SCRANTON_CREDENTIALS_DIR', 'PI_CODING_AGENT_DIR', 'TMPDIR', 'SCRANTON_PIPELINE_WORKSPACE_ROOT']) {
  fs.mkdirSync(process.env[key] = path.join(folder, key));
}
Object.assign(process.env, { TEMP: process.env.TMPDIR, TMP: process.env.TMPDIR, NO_PROXY: '127.0.0.1' });
if (bundle) Object.assign(process.env, desktopEnv(bundle, process.env.HOME));
const load = name => import(pathToFileURL(path.join(root, 'src/core', name + '.js')));
const { createCredentials } = await load('credentials/index');
const { createProjectRegistry } = await load('projects');
const { createPipelineSupervisor } = await load('pipeline-supervisor');
const { resolvePipelineCommand } = await load('pipeline-command');
const python = resolvePipelineCommand().argv[0];
const read = { kind: 'need_context', context_requests: [{ kind: 'read', path: 'calculator.py' }] };
const planner = { kind: 'plan', plan: { summary: 'Fix addition',
  acceptance_criteria: [{ id: 'sum', text: 'add(2, 3) returns 5', verified_by: 'checks', checks: ['unit'] }],
  steps: [{ id: 'fix', title: 'Correct addition', description: 'Replace subtraction with addition',
    files: [{ path: 'calculator.py', action: 'modify' }], criteria: ['sum'] }] } };
const implementer = { kind: 'edits', summary: 'Correct arithmetic', edits: [{ path: 'calculator.py', action: 'modify',
  replacements: [{ search: 'return a - b', replace: 'return a + b' }] }] };
const reviewer = { verdict: 'approve', summary: 'Arithmetic corrected and verified',
  criteria: [{ id: 'sum', status: 'met', evidence: 'Unit check passed' }], findings: [] };
const answers = { planner, implementer, reviewer };
let calls;
const fresh = () => 'fixture-' + randomBytes(16).toString('hex');
const keys = [fresh(), fresh(), fresh()];
const servers = [];
async function endpoint(index) {
  const app = http.createServer(async (req, res) => {
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { model, tools } = JSON.parse(body);
      const key = req.headers['x-api-key'] ?? req.headers.authorization?.slice(7);
      const text = JSON.stringify(model === 'planner' && !calls.length ? read : answers[model]);
      calls.push({ index, model, key: keys.indexOf(key), tools: tools?.length ?? 0 });
      assert.ok(text);
      if (req.headers['x-api-key']) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const events = [
          { type: 'message_start', message: { usage: { input_tokens: 100 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 100 } },
          { type: 'message_stop' },
        ];
        res.end(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'offline', object: 'chat.completion', model, created: 1,
          choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 } }));
      }
    } catch { res.writeHead(400); res.end(); }
  });
  servers.push(app);
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  return 'http://127.0.0.1:' + app.address().port + '/v1';
}
const urls = [await endpoint(0), await endpoint(1)];
const dataDir = path.join(folder, 'data');
const auth = await createCredentials();
const supervisor = createPipelineSupervisor({ dataDir, auth, agentsMd: false });
const registry = createProjectRegistry({ dataDir });
const roles = Object.keys(answers), id = 'local-fixture';
const models = Object.fromEntries(roles.map(model => [model, { provider: id, model }]));
const report = [];
try {
  for (const api of ['openai-completions', 'anthropic-messages']) {
    const bind = async (target, key) => {
      if (auth.store.read().providers[id]) await auth.removeProvider(id);
      await auth.addProvider({ id, api, baseUrl: urls[target], models: roles.map(id => ({ id })), key: keys[key] });
    };
    calls = [];
    await bind(0, 0);
    const workspace = path.join(folder, api), file = path.join(workspace, 'calculator.py');
    fs.mkdirSync(workspace);
    fs.writeFileSync(file, 'def add(a, b):\n    return a - b\n');
    fs.writeFileSync(path.join(workspace, 'check.py'), 'from calculator import add\nassert add(2,3) == 5\n');
    const project = registry.addProject({ name: api, workspace });
    const chat = registry.createChat(project.id, { engine: 'pipeline' });
    const { runId } = await supervisor.start(project, chat, { task: 'Fix addition', models, delivery: 'apply',
      sandbox: { mode: 'host', trustHost: true }, grounding: 'observe',
      checks: [{ id: 'unit', kind: 'test', command: '"' + python + '" -B check.py' }] });
    const wait = async () => {
      const end = performance.now() + 90000;
      while (supervisor.owns(chat) && performance.now() < end) await sleep(20);
      assert.ok(!supervisor.owns(chat));
      const { status, launchError } = await supervisor.inspect(chat, runId);
      assert.ok(status, JSON.stringify({ api, calls, launchFailed: Boolean(launchError) }));
      return status;
    };
    const decide = ({ gate, digest }) => supervisor.action(chat, runId, 'decision', { gate, digest, decision: 'approve' });
    const plan = await wait();
    assert.equal(plan.pending?.gate, 'plan', JSON.stringify({ api, calls, failure: plan.failure?.code }));
    const first = calls.length;
    await bind(1, 1);
    let refused = false;
    try { await decide(plan.pending); }
    catch (error) {
      if (error.status !== 400) throw error;
      refused = true;
    }
    const after = await wait(), unrelatedRequests = calls.length - first;
    const retained = after.pending?.gate === 'plan' && after.pending.digest === plan.pending.digest;
    if (retained) {
      assert.match(fs.readFileSync(file, 'utf8'), /a - b/);
      await bind(0, 2);
      await decide(plan.pending);
    }
    const delivery = await wait();
    assert.equal(delivery.pending?.gate, 'delivery', JSON.stringify({ api, calls, failure: delivery.failure?.code }));
    const previous = calls.length;
    await auth.removeProvider(id);
    let signedOut = false;
    try {
      await decide(delivery.pending);
      signedOut = (await wait()).status === 'succeeded' && /a \+ b/.test(fs.readFileSync(file, 'utf8'));
    } catch (error) { if (error.status !== 400) throw error; }
    const result = { api, refused, retained, unrelatedRequests, signedOut, calls,
      noModelOnDelivery: previous === calls.length, noTools: calls.every(c => c.tools === 0),
      validRotation: calls.slice(first).length >= 2 && calls.slice(first).every(c => c.index === 0 && c.key === 2),
      firstRoute: first === 2 && calls.slice(0, first).every(c => c.index === 0 && c.key === 0) };
    report.push(result);
    console.log(JSON.stringify(result));
  }
  assert.ok(report.every(r => r.refused && r.retained && r.unrelatedRequests === 0 && r.signedOut && r.noModelOnDelivery &&
    r.noTools && r.validRotation && r.firstRoute), 'Provider transition checks failed');
} finally {
  await supervisor.close();
  await auth.close();
  for (const server of servers) { server.closeAllConnections(); server.close(); }
  fs.rmSync(folder, { recursive: true, force: true });
}

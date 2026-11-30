// Child process for pipeline-learner-guard.test.js: a supervisor that starts one real (fake-engine) run in a
// project with learning on, prints LEARNING once the background learner runs, then waits to be killed.
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createProjectRegistry } from '../../../src/core/projects.js';
import { createPipelineSupervisor } from '../../../src/core/pipeline-supervisor.js';

const dir = process.env.GUARD_TEST_DIR;
const models = Object.fromEntries(['planner', 'implementer', 'reviewer'].map((r) => [r, { provider: 'openai', model: 'gpt-4o' }]));
const auth = { listAccounts: () => [{ id: 'openai', label: 'OpenAI', kind: 'api_key', status: 'signed_in' }], resolveAuth: async () => ({ type: 'api_key', key: 'test-guard-key-0123456789' }), close() {} };
const dataDir = path.join(dir, 'data'), workspace = path.join(dir, 'source');
fs.mkdirSync(workspace, { recursive: true });
const registry = createProjectRegistry({ dataDir }), project = registry.addProject({ name: 'Guard', workspace });
const chat = registry.createChat(project.id, { engine: 'pipeline' });
const lib = path.join(dataDir, 'projects', project.id, 'skills');
fs.mkdirSync(lib, { recursive: true });
fs.writeFileSync(path.join(lib, 'library.json'), JSON.stringify({ schema: 1, revision: 1, settings: { mode: 'auto' }, skills: [] }));
const supervisor = createPipelineSupervisor({ dataDir, env: process.env, auth, agentsMd: true });
await supervisor.start(project, chat, { task: 'Guard fixture', models, sandbox: { mode: 'host', trustHost: true }, delivery: 'patch' });
while (!supervisor.skills(project.id).learning) await sleep(25);
console.log('LEARNING');
await sleep(600000);

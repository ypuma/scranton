import './isolation-test-root.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './credentials/helpers.js';
import { createPipelineModels } from '../../src/core/pipeline-models.js';
import { providerRoute } from '../../src/core/credentials/index.js';
import { createCompletionClient } from '../../tools/completion-client.js';

const roles = ['planner', 'implementer', 'reviewer'];
const choices = (provider, model, thinking) => Object.fromEntries(roles.map(role =>
  [role, { provider, model, ...(thinking ? { thinking } : {}) }]));
const custom = { id: 'my-lab', api: 'anthropic-messages', models: [{ id: 'offline' }], baseUrl: 'https://one.invalid/v1' };
const selected = choices(custom.id, 'offline', 'low');
const next = { ...custom, baseUrl: 'https://two.invalid/v1' };

async function setup(t, overrides = {}) {
  const local = fixture(t);
  const auth = await local.create();
  await auth.addProvider({ ...custom, key: 'synthetic-first' });
  const switchTo = async (definition) => {
    await auth.removeProvider(custom.id);
    await auth.addProvider({ ...definition, key: 'synthetic-replacement' });
  };
  const make = service => createPipelineModels({ env: { ...local.env, ...overrides }, auth: service, remember() {} });
  const account = make(auth);
  t.after(async () => { await account.closeAccounts(); await auth.close(); });
  return { ...account, auth, switchTo, make };
}

test('custom bridges pin the endpoint, tolerate a new install and still recheck it inside the helper', async t => {
  const { credentials, auth, switchTo } = await setup(t);
  const { models: pinned } = await credentials(selected);
  const route = providerRoute(custom);
  for (const { command } of Object.values(pinned)) {
    assert.equal(command[command.indexOf('--route') + 1], route);
    assert.ok(!JSON.stringify(command).includes(custom.baseUrl));
    command.splice(0, 2, 'old-node', 'Z:\\previous install\\pipeline-pi-complete.js');
  }
  await switchTo(custom);
  const current = await credentials(selected, { pinned });
  assert.deepEqual(current.extra, {});
  assert.notEqual(current.models.planner.command[0], 'old-node');
  assert.equal((await auth.resolveAuth(custom.id, { route })).key, 'synthetic-replacement');
  await switchTo(next);
  await assert.rejects(credentials(selected, { pinned }), /changed/);
  await assert.rejects(auth.resolveAuth(custom.id, { route }), { code: 'SCRANTON_PROVIDER_CHANGED' });
  await assert.rejects(createCompletionClient({ ...selected.planner, route }, 128,
    { credentialsFactory: () => auth, fetcher: () => assert.fail('unexpected request') }), /changed/i);
});

test('direct account change between catalogue and credential lookup is detected by the store', async t => {
  const { auth, switchTo, make } = await setup(t);
  await switchTo({ ...custom, api: 'openai-completions' });
  const account = make({ ...auth, async resolveAuth(...args) {
    await switchTo({ ...next, api: 'openai-completions' });
    return auth.resolveAuth(...args);
  } });
  await assert.rejects(account.credentials(choices(custom.id, 'offline')), /endpoint changed/i);
});

test('old bridge bindings only permit path and token limit changes', async t => {
  const { credentials } = await setup(t);
  const { models: pinned } = await credentials(selected);
  for (const model of Object.values(pinned)) {
    model.command.splice(model.command.indexOf('--route'), 2);
    model.max_output_tokens = 1;
  }
  assert.equal((await credentials(selected, { pinned })).models.planner.model, 'offline');
  for (const token of ['my-lab', 'offline', 'low', pinned.planner.command[1]]) {
    const changed = structuredClone(pinned);
    changed.planner.command[changed.planner.command.indexOf(token)] = 'changed';
    await assert.rejects(credentials(selected, { pinned: changed }), /changed/);
  }
  await assert.rejects(credentials(selected, { pinned: null }), /changed/);
});

test('saved bridges can use an API-key login but keyless direct routes stop before plan approval', async t => {
  const calls = [];
  let kind = 'oauth';
  const { make } = await setup(t, { OPENAI_API_KEY: 'synthetic-direct' });
  const { credentials } = make({
    listAccounts: () => [{ id: 'openai', kind, status: 'signed_in' }],
    resolveAuth: async id => { calls.push(id); return { key: 'synthetic-direct' }; },
  });
  const bridgeChoices = choices('openai', 'gpt-4o', 'low');
  const bridge = await credentials(bridgeChoices);
  kind = 'api_key';
  const rebound = await credentials(bridgeChoices, { pinned: bridge.models });
  assert.deepEqual(rebound, bridge);
  assert.deepEqual(calls, []);
  const direct = choices('openai', 'gpt-4o');
  const { models: pinned } = await credentials(direct);
  assert.deepEqual(calls, ['openai'], 'one lookup for all three roles');
  kind = 'oauth';
  await assert.rejects(credentials(direct, { pinned }), /changed/);
  assert.deepEqual(calls, ['openai']);
});

test('the optional learner receives only provider aliases belonging to its planner', async t => {
  const { make, auth } = await setup(t, { OPENAI_API_KEY: 'synthetic-one', ANTHROPIC_API_KEY: 'synthetic-two' });
  const { credentials, modelCatalog } = make({ ...auth,
    listAccounts: () => ['openai', 'anthropic'].map(id => ({ id, kind: 'oauth', status: 'signed_in' })) });
  const [planner, implementer] = (await modelCatalog()).map(p => ({ provider: p.provider, model: p.models[0].id }));
  const all = { planner, implementer, reviewer: implementer };
  const full = await credentials(all);
  assert.deepEqual(Object.keys(full.extra).sort(), ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']);
  const learner = await credentials(all, { only: ['planner'], pinned: full.models });
  assert.deepEqual(Object.keys(learner.extra), ['OPENAI_API_KEY']);
  assert.deepEqual(Object.keys(learner.models), ['planner']);
});

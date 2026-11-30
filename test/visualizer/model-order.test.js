// Every model list of the page shows the newest model first (js/model-order.js): by the version the id names, then
// by the date of a snapshot, with "-latest" aliases leading. Both pickers (team runs and Pipeline runs) use it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { modelAge, newestFirst } from '../../visualizer/public/js/model-order.js';
import { modelGroups } from '../../visualizer/public/js/accounts.js';
import { modelGroups as pipelineGroups } from '../../visualizer/public/js/pipeline-model.js';

const ids = (list) => newestFirst(list.map((id) => ({ id }))).map((m) => m.id);

test('the version an id names, a size or a name after it left out, and the date of a snapshot', () => {
  assert.deepEqual(modelAge('claude-opus-4-5'), { latest: false, major: 4, minor: 5, date: 0 });
  assert.deepEqual(modelAge('claude-haiku-4-5-20251001'), { latest: false, major: 4, minor: 5, date: 20251001 });
  assert.deepEqual(modelAge('gpt-5.4-mini'), { latest: false, major: 5, minor: 4, date: 0 });
  assert.deepEqual(modelAge('gpt-4o-2024-11-20'), { latest: false, major: 4, minor: 0, date: 20241120 });
  assert.deepEqual(modelAge('gemma-4-26b-a4b-it'), { latest: false, major: 4, minor: 0, date: 0 }, '26b is a size, not 4.26');
  assert.deepEqual(modelAge('deep-research-preview-04-2026'), { latest: false, major: -1, minor: 0, date: 20260400 });
  assert.deepEqual(modelAge('gemini-pro-latest'), { latest: true, major: -1, minor: 0, date: 0 });
  assert.deepEqual(modelAge('gpt-5-chat-latest'), { latest: true, major: 5, minor: 0, date: 0 });
  assert.equal(modelAge(undefined).major, -1);
});

test('the newest first: a higher version, a two-digit minor above a one-digit one, an alias before its snapshots', () => {
  assert.deepEqual(ids(['gpt-5', 'gpt-5.10', 'gpt-5.9', 'gpt-6']), ['gpt-6', 'gpt-5.10', 'gpt-5.9', 'gpt-5']);
  assert.deepEqual(ids(['claude-sonnet-4-5-20250929', 'claude-sonnet-4-5', 'claude-sonnet-5']), ['claude-sonnet-5', 'claude-sonnet-4-5', 'claude-sonnet-4-5-20250929']);
  assert.deepEqual(ids(['gpt-4o-2024-05-13', 'gpt-4o-2024-11-20', 'gpt-4o-2024-08-06']), ['gpt-4o-2024-11-20', 'gpt-4o-2024-08-06', 'gpt-4o-2024-05-13']);
  // an alias without a version points at the newest and leads; one with a version leads its own version
  assert.deepEqual(ids(['gpt-5', 'gpt-6', 'gpt-5-chat-latest', 'chat-latest']), ['chat-latest', 'gpt-6', 'gpt-5-chat-latest', 'gpt-5']);
  // equals keep the catalogue's order; an id without a number goes last
  assert.deepEqual(ids(['gpt-5.4', 'gpt-5.4-mini', 'gpt-5.4-pro', 'mystery']), ['gpt-5.4', 'gpt-5.4-mini', 'gpt-5.4-pro', 'mystery']);
  assert.deepEqual(newestFirst(null), []);
});

test('the shipped catalogue: each provider\'s newest models lead its list', () => {
  const catalogue = JSON.parse(readFileSync(new URL('../../src/core/llm/models.json', import.meta.url), 'utf8'));
  const first = (provider, n) => newestFirst(catalogue.filter((m) => m.provider === provider)).slice(0, n).map((m) => m.id);
  assert.deepEqual(first('anthropic', 3), ['claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5']);
  assert.deepEqual(first('openai', 5), ['chat-latest', 'gpt-daybreak-blue-latest', 'gpt-daybreak-red-latest', 'gpt-6.1-sol', 'gpt-6.1-terra']);
  assert.ok(first('google', 5).includes('gemini-4-argon'));
});

test('both pickers list each provider\'s models newest first', () => {
  const team = modelGroups({ providers: [{ id: 'openai', label: 'OpenAI', signedIn: true, models: [{ id: 'gpt-5', name: 'GPT-5' }, { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol' }, { id: 'gpt-5.5', name: 'GPT-5.5' }] }] });
  assert.deepEqual(team[0].options.map((o) => o.text), ['GPT-6.1 Sol', 'GPT-5.5', 'GPT-5']);
  const pipeline = pipelineGroups([{ provider: 'anthropic', label: 'Anthropic', supported: true, models: [{ id: 'claude-opus-4-5', label: 'Opus 4.5' }, { id: 'claude-opus-5-5', label: 'Opus 5.5' }] }]);
  assert.deepEqual(pipeline[0].options.map((o) => o.text), ['Opus 5.5', 'Opus 4.5']);
});

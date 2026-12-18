// The New run drawer as the island draws it (visualizer/src/run/) from run-form-store.js, model-picker-store.js and
// pipeline-form-store.js: the team form with its Options fold, the gate rows and the model rows, the acknowledgement
// that comes with the trusted host and takes the focus, the error line, and the Pipeline form with its detected rows.
// The stores' logic is driven by the drawer tests through fixtures/run-probe.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { islandsSkip, loadIsland, host, view as $, assertSameNode } from './fixtures/islands.js';

const CONTROL = {
  v: 1, enabled: true, workspace: '/work/core', scenarios: ['happy'], run: null, lastExit: null, pendingHuman: null, instances: {}, recoveryRequired: false,
};
const CATALOG = { providers: [{ id: 'openai', label: 'ChatGPT', signedIn: true, models: [{ id: 'gpt-a', name: 'GPT A' }] }] };
const PIPELINE = { available: true, reason: null, version: '0.1.0', source: 'dev', sandbox: {}, models: [] };
const DETECT = { git: true, checks: [{ id: 'test', kind: 'test', command: 'npm test', reason: 'package.json has a test script' }], setup: [] };

test('team form, Options, gates and models; the trusted host brings its acknowledgement; the Pipeline form draws its rows', { skip: islandsSkip }, async (t) => {
  const { act, mountRun } = await loadIsland('run/index.jsx');
  const { createControlPanel } = await import('../../visualizer/public/js/control-panel.js');
  const { createModelPickerStore } = await import('../../visualizer/public/js/model-picker-store.js');
  const { createPipelineFormStore } = await import('../../visualizer/public/js/pipeline-form-store.js');
  const { createState } = await import('../../visualizer/public/js/state.js');
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const posts = [];
  globalThis.fetch = async (url, opts = {}) => {
    if (opts.method === 'POST') {
      posts.push(url);
      return Response.json(url.endsWith('/detect') ? DETECT : { pid: 9 }, { status: url.endsWith('/detect') ? 200 : 202 });
    }
    if (url === '/api/models') return Response.json(CATALOG);
    if (url === '/api/pipeline') return Response.json(PIPELINE);
    return Response.json(CONTROL);
  };
  // the panel reads the top bar and the answer panels; the page's elements it needs are made bare here
  for (const id of ['run-actions', 'new-run', 'stop-run', 'notify-toggle', 'hitl', 'hitl-title', 'hitl-meta', 'hitl-reason', 'hitl-actions', 'hitl-feedback',
    'hitl-text', 'hitl-count', 'hitl-cancel', 'hitl-send', 'hitl-status', 'exit-panel', 'exit-hint', 'exit-title', 'exit-aside', 'exit-tail', 'exit-dismiss',
    'empty-cli', 'empty-control', 'empty-control-title', 'empty-control-detail', 'recovery', 'recovery-title', 'recovery-meta', 'recovery-detail',
    'recovery-stop', 'recovery-check', 'recovery-status', 'recovery-release', 'recovery-error', 'recovery-times', 'release-note', 'control-announcer']) {
    if (!document.getElementById(id)) document.body.append(Object.assign(document.createElement(id.endsWith('feedback') ? 'form' : 'div'), { id }));
  }
  const picker = createModelPickerStore({ openAccounts() {}, canOpenAccounts: () => false });
  const pipe = createPipelineFormStore();
  const stub = { setHumanWhere() {}, setRunMode() {} };
  const panel = createControlPanel({ dashboard: stub, pipeline: stub, lanes: stub, models: picker, pipelineForm: pipe, getState: () => createState(), url: (s) => `/api/projects/core/chats/a/${s}` });
  t.after(() => act(async () => { panel.closeRun(); panel.setMode('demo'); await sleep(350); }));
  const run = (fn) => act(async () => { await fn(); await sleep(40); });
  await act(async () => { mountRun(host('run'), { form: panel.runForm, picker, pipe, onSubmit: panel.submitRun }); });
  await run(() => panel.setMode('live'));
  await run(() => panel.refresh());
  document.getElementById('new-run').tabIndex = 0;
  document.getElementById('new-run').focus();

  await run(() => panel.openRun());
  assert.equal(document.querySelector('#run-dialog')?.open, true);
  assert.equal($('run-dialog-title').textContent, 'New run');
  assert.equal($('f-request').input.maxLength, 32768);
  assert.ok(document.querySelector('[data-dictate="f-request"]'), 'the mic host is there for dictation.js');
  assertSameNode(document.activeElement, $('f-request').input, 'the request takes the focus');
  assert.match($('run-options-summary').textContent, /^Checks: Review \+ Security, then Tests/);
  assert.equal($('run-options').el.querySelector('[aria-expanded]')?.getAttribute('aria-expanded'), 'false', 'Options is a closed fold');

  await run(() => panel.runForm.setOptions(true));
  assert.equal($('f-workspace').value, '/work/core');
  await run(() => panel.runForm.set('demo', true));
  assert.match($('f-demo-state').textContent, /writes sample files in the selected workspace/);
  await run(() => panel.runForm.set('demo', false));
  assert.equal($('f-approve-timeout').input.maxLength, 5);
  assert.equal($('f-stage-oscar').input.maxLength, 2);
  assert.equal($('f-image').input.maxLength, 256);
  await run(() => document.querySelector('.sheet-index [aria-controls="exec-fields"]').click());
  assert.equal($('exec-fields').el.open, true);
  assertSameNode(document.activeElement, $('exec-fields').el.querySelector('summary'));
  assert.deepEqual(['oscar', 'hank', 'angela'].map((id) => $(`f-gate-${id}`).checked), [true, true, true]);
  assert.deepEqual(['oscar', 'hank', 'angela'].map((id) => $(`f-stage-${id}`).value), ['1', '1', '2']);
  assert.equal($('f-gates-summary').textContent, 'Review + Security → Tests, after each developer turn');
  assert.equal(Boolean($('model-fields').missing), false, 'the model list came in');
  assert.match($('f-model-michael-about').textContent, /id michael$/);
  assert.equal($('f-trusted').missing, true, 'no acknowledgement without the trusted host');

  // lead mode sits beside Skip planning in Advanced; ticking one clears the other
  await run(() => panel.runForm.setAdvanced(true));
  const page = document.body.textContent;
  assert.ok(page.includes('Orchestrator leads the run'), 'the lead option is labelled');
  assert.ok(page.includes('The Planner stays in charge for the whole run: it plans, delegates, reads every report and decides the next step. Uses more Planner tokens.'));
  await run(() => $('f-noplan').input.click());
  assert.equal($('f-noplan').checked, true);
  await run(() => $('f-lead').input.click());
  assert.deepEqual([$('f-lead').checked, $('f-noplan').checked], [true, false]);
  await run(() => $('f-lead').input.click());
  assert.equal($('f-lead').checked, false);
  await run(() => panel.runForm.setAdvanced(false));

  await run(() => { panel.runForm.set('request', 'Build it'); });
  await run(() => $('f-sandbox-host').input.click());
  assert.equal(Boolean($('f-trusted').missing), false);
  assertSameNode(document.activeElement, $('f-trusted').input, 'the acknowledgement takes the focus');
  await run(() => panel.submitRun());
  assert.deepEqual(posts, [], 'nothing starts without it');
  assert.match($('run-error').textContent, /^Confirm that the agents may run commands directly on this computer/);
  await run(() => $('f-trusted').input.click());
  await run(() => panel.submitRun());
  assert.deepEqual(posts, ['/api/projects/core/chats/a/runs']);
  await run(() => sleep(400));
  assert.equal(document.querySelector('#run-dialog')?.open ?? false, false, 'a started run closes the drawer');

  // a new chat may run the Pipeline: its form replaces the team fields and shows the detected check
  await run(() => panel.openRun({ target: { title: 'New chat in Core', project: 'core', workspace: '/work/core', start: async () => ({ ok: true }), startPipeline: async () => ({ ok: true }) } }));
  await sleep(50);
  await run(() => {});
  assert.equal($('f-engine-auto').checked, true);
  assert.match(document.body.textContent, /Pipeline.*default/);
  const request = $('f-request').input;
  const key = pipe.snapshot().checks[0]?.key;
  assert.ok(key, 'a detected check row');
  assert.deepEqual([$(`${key}-id`).value, $(`${key}-cmd`).value], ['test', 'npm test']);
  await run(() => pipe.setDemo(true));
  assert.match($('pf-delivery').el.textContent, /sample folder/);
  await run(() => pipe.setDemo(false));
  assert.match($('pf-delivery').el.textContent, /project folder/);
  await run(() => panel.runForm.set('request', 'Split this into milestones'));
  assertSameNode($('f-request').input, request, 'typing through a route change keeps the request editor');
  await run(() => panel.runForm.set('demo', true));
  assert.match($('f-demo-state').textContent, /separate sample folder/);
  assert.match($('f-demo-state').textContent, /project files stay unchanged/);
  assert.match($('f-workspace').value, /sample folder/i);
  await run(() => panel.runForm.set('demo', false));
  assert.equal($('f-workspace').value, '/work/core');
  assert.equal($('run-form').el.dataset.engine, 'team');
  assert.match(document.body.textContent, /Team.*milestones/);
  await run(() => $('f-engine-team').input.click());
  assert.equal($('pf-task').missing, true);
  assert.equal(Boolean($('f-request').missing), false, 'the team fields come back');
});

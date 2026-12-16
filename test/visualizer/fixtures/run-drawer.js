// The New run drawer with the real model picker and a fake server, for the Workflow and model tests.
import { createControlPanel } from '../../../visualizer/public/js/control-panel.js';
import { confirmProbe } from './confirm.js';
import { createModelPickerStore } from '../../../visualizer/public/js/model-picker-store.js';
import { runProbe } from './run-probe.js';
import { panelsProbe } from './panels-probe.js';
import { topbarProbe } from './topbar-probe.js';
import { createState } from '../../../visualizer/public/js/state.js';
import { WORKFLOW_KEY } from '../../../visualizer/public/js/control.js';
import { installDom } from './fake-dom.js';

export const CATALOG = { providers: [{ id: 'openai', label: 'ChatGPT', signedIn: true, models: [{ id: 'gpt-a', name: 'GPT A' }] }] };
export const CONTROL = {
  v: 1, enabled: true, workspace: 'C:\\work\\core', scenarios: ['happy'], run: null, lastExit: null, pendingHuman: null, instances: {}, recoveryRequired: false,
};

export function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), map };
}

// stored: the workflow kept from before (a value to stringify, or { raw } text); reject: the 400 message of a POST.
// server.control may be swapped between polls. catalog: GET /api/models (null: it fails with a 500).
// agents: the Agents drawer is available; agentsOpened counts its opens from the model picker. chatKey(): the chat
// on screen as trust.js names it.
export function harness({ reject = null, stored, control = CONTROL, models: storedModels, catalog = CATALOG, agents = false, chatKey, limits } = {}) {
  const page$ = installDom();
  const initial = {};
  if (stored !== undefined) initial[WORKFLOW_KEY] = typeof stored?.raw === 'string' ? stored.raw : JSON.stringify(stored);
  if (storedModels) initial['scranton.models'] = JSON.stringify(storedModels);
  const storage = fakeStorage(initial);
  globalThis.localStorage = storage;
  const posts = [];
  const server = { control };
  globalThis.fetch = async (url, opts = {}) => {
    if (opts.method === 'POST') {
      posts.push({ url, body: JSON.parse(opts.body) });
      return reject ? { ok: false, status: 400, json: async () => ({ error: reject }) } : { ok: true, status: 202, json: async () => ({ pid: 9 }) };
    }
    if (url === '/api/models') return catalog ? { ok: true, status: 200, json: async () => catalog } : { ok: false, status: 500, json: async () => null };
    return { ok: true, status: 200, json: async () => structuredClone(server.control) };
  };
  const opened = { agents: 0 };
  const picker = createModelPickerStore({ openAccounts() {}, canOpenAccounts: () => false });
  const stub = { setHumanWhere() {}, setRunMode() {} };
  const panel = createControlPanel({ dashboard: stub, pipeline: stub, lanes: stub, models: picker, getState: () => createState(), url: (s) => `/api/projects/core/chats/a/${s}`, chatKey, limits });
  const $ = runProbe({ form: panel.runForm, picker, submit: panel.submitRun }, panelsProbe(panel.panels, topbarProbe(panel.topbar, page$)));
  // the picker as the tests know it: field(role) is the select of a role, null when it has none
  const models = Object.assign(Object.create(picker), { field: (role) => (picker.has(role) ? $(`f-model-${role}`) : null) });
  const tick = () => new Promise((r) => setTimeout(r, 10));
  // one gate row: its check box, its stage number and its name
  const row = (id) => {
    const g = panel.runForm.snapshot().workflow.rows.find((r) => r.id === id);
    return g && { li: { dataset: { gate: id }, title: g.description }, box: $(`f-gate-${id}`), stage: $(`f-stage-${id}`), name: { textContent: g.name } };
  };
  const ids = () => $('f-gate-list').childNodes.map((n) => n.dataset.gate);
  const toggle = async (id, on) => {
    row(id).box.checked = on;
  };
  const stage = async (id, n) => {
    row(id).stage.value = String(n);
  };
  // { id: stage, 0 when off } as the rows show it
  const shown = () => Object.fromEntries(ids().map((id) => [id, row(id).box.checked ? Number(row(id).stage.value) : 0]));
  const select = (role) => models.field(role);
  const pick = async (values) => {
    for (const [role, v] of Object.entries(values)) select(role).value = v;
  };
  const open = async () => {
    panel.setMode('live');
    await tick();
    panel.openRun();
    await tick();
    $('f-request').value = 'Build it';
  };
  // a sandbox as the human picks it: 'scranton' | 'docker' | 'host'; true is the trusted host (acknowledged), false Docker
  const sandbox = async (pick) => {
    const mode = pick === true ? 'host' : pick === false ? 'docker' : pick;
    $(`f-sandbox-${mode}`).checked = true;
    $('f-trusted').checked = mode === 'host';
  };
  return { confirm: confirmProbe(panel.confirmStore), $, panel, models, posts, storage, server, tick, row, ids, toggle, stage, shown, select, pick, open, sandbox, opened };
}

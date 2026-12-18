// The team part of the New run drawer without the DOM: the request, the workspace, the Workflow gates and their
// stages, the execution choices (sandbox, network, permissions, approvals, parallel milestones), the Advanced fields,
// the demo and the run error with the fields it is about. control-panel.js polls, starts the run and feeds the
// control document in; the run drawer island renders the snapshot. The gate choice lasts across runs and reloads.
import {
  WORKFLOW_KEY, WORKFLOW_DEFAULT, parseStoredWorkflow, gateCatalog, configuredChoice, workflowGates, stagesOf, buildWorkflow, customNames,
  workflowNote, executionDefaults, permissionsDefault, REQUEST_MAX,
} from './control.js';
import { isTrusted } from './trust.js';
import { workflowText, theName, roleDescription } from './state.js';
import { RUN_DEFAULTS_KEY, parseRunDefaults } from './prefs.js';
import { store } from './control-panel.js';
import { clip } from './control.js';

export const WORKSPACE_HINT = 'Absolute path where the agents work. Created if missing.';
const SANDBOX_TEXT = { scranton: 'Scranton sandbox', docker: 'Docker sandbox', host: 'no sandbox' };
const PERMISSIONS_TEXT = { auto: 'auto-approves access', bypass: 'bypasses permissions' };
const DEMO_NOTE = 'The demo simulates model responses and shell commands. File changes are real. No approvals or sandbox are active.';

// the input each error field names, as the drawer's ids say it
export const FIELD_IDS = {
  request: 'f-request', workspace: 'f-workspace', maxCycles: 'f-cycles', maxStalledCycles: 'f-stalled', milestoneTokenBudget: 'f-budget',
  scenario: 'f-scenario', delayMs: 'f-delay', maxParallel: 'f-parallel', sandbox: 'f-sandbox-scranton', trustedHost: 'f-trusted', sandboxImage: 'f-image',
  sandboxNetwork: 'f-network', approvals: 'f-approve-shell', approvalTimeout: 'f-approve-timeout', permissions: 'f-permissions-ask', lead: 'f-lead',
};

// getControl(): the control document of the chat; models: the model picker store (model-picker-store.js)
// onClose(): the drawer asked to close (Escape, Cancel, the backdrop); the run control decides
export function createRunFormStore({ getControl, models = null, onClose = null, onRequest = null }) {
  const listeners = new Set();
  let shown = false;
  let control = getControl();
  let f = {
    request: '', workspace: '', cycles: '', stalled: '', budget: '', noPlan: false, lead: false, demo: false, scenario: '', delay: '250',
    parallel: '', sandbox: 'scranton', trusted: false, image: '', network: false, approveShell: false, approveFiles: false,
    approvalTimeout: '600', permissions: 'ask', host: false,
  };
  let fixedWorkspace = false;
  let workspaceTouched = false;
  let parallelTouched = false;
  let sandboxTouched = false;
  let permissionsTouched = false;
  let networkTouched = false;
  let keptTrust = false;
  // the chat the acknowledgement box was last filled for: a tick given to one chat is not carried to another
  let trustFor = null;
  let defaults = { maxParallel: 1, image: '' };
  let scenariosKey = '';
  let scenarios = [];
  let title = 'New run';
  // a task run (docs/CONTROL.md "Task chats"): the instruction, the Assistant's model, the permissions and whether it
  // runs on this computer; null: the Team form
  let task = null;
  let options = false;
  let advanced = false;
  let error = '';
  let invalid = new Set();
  let focus = { to: null, seq: 0 };
  // configGates: the exact gates of a configured workflow the stage numbers cannot say, null once the human picks
  let configGates = null;
  let adoptedKey = 'null';
  // one row per gate of the catalog: { id, on, stage }
  let gates = [];
  let rowsKey = '';
  let foot = { block: '', submitDisabled: true, submitting: false };
  let snap = null;

  const want = (to) => { focus = { to, seq: focus.seq + 1 }; };
  const gateOrder = () => gateCatalog(control).map((g) => g.id);
  // the stored choice, with the ids the server does not list (any more) dropped
  const storedChoice = () => parseStoredWorkflow(store.get(WORKFLOW_KEY), gateOrder());
  // { stages } with an entry for every gate that is on, its stage as typed
  const workflowChoice = () => ({
    stages: Object.fromEntries(gates.filter((g) => g.on).map((g) => [g.id, g.stage])),
    ...(configGates ? { gates: configGates } : {}),
  });

  // a stored choice from before the stage editor is shown as the stages it meant; it is stored in the new form only
  // once the human picks
  function showWorkflow(choice) {
    const stages = choice.gates ? choice.stages : stagesOf(workflowGates(choice, gateOrder()));
    gates = gates.map((g) => (Object.hasOwn(stages, g.id) ? { ...g, on: true, stage: String(stages[g.id]) } : { ...g, on: false }));
    configGates = choice.gates ?? null;
  }

  // The rows follow the server's catalog; a row that stays keeps what the human set in it.
  function syncGateRows() {
    const list = gateCatalog(control);
    const key = JSON.stringify(list);
    if (key === rowsKey) return false;
    rowsKey = key;
    const last = Math.max(1, ...gates.map((g) => Number(g.stage) || 1));
    gates = list.map((g) => gates.find((x) => x.id === g.id)
      // an off built-in waits at its default stage, a new custom gate at the last one
      ?? { id: g.id, on: false, stage: String(Object.hasOwn(WORKFLOW_DEFAULT.stages, g.id) ? WORKFLOW_DEFAULT.stages[g.id] : last) });
    return true;
  }

  function workflowView() {
    const list = gateCatalog(control);
    const names = customNames(control);
    const built = buildWorkflow(workflowChoice(), gateOrder(), names);
    const stages = built.gates ?? [];
    const bad = !f.demo && built.error;
    return {
      rows: gates.map((g) => {
        const c = list.find((x) => x.id === g.id) ?? {};
        return {
          ...g, name: c.name ?? g.id, title: c.title || 'custom gate',
          // what the gate does, in full, is a hover away
          description: c.builtin ? roleDescription(g.id) : '',
          stageLabel: `Stage of ${c.builtin ? theName(g.id) : c.name}, 1 to ${list.length}`,
          disabled: f.demo, stageDisabled: f.demo || !g.on,
          invalid: invalid.has(`stage.${g.id}`) || (invalid.has('workflow') && g.id === gates[0]?.id),
        };
      }),
      summary: {
        tone: bad ? 'error' : '',
        text: f.demo ? 'A demo runs its scripted agents; no gate choice is sent.' : bad ? built.error : `${workflowText(stages, names)}, after each developer turn`,
      },
      note: f.demo || bad ? '' : workflowNote(control.workflow, stages, names),
      demo: f.demo,
      stages, names, bad,
    };
  }

  // What the closed Options fold holds, in words a first run can read: the checks, the sandbox, what is asked first,
  // how many milestones at once.
  function optionsSummary(w) {
    if (f.demo) return `Demo with scripted agents${f.scenario ? `: ${f.scenario}` : ''}`;
    const gatesText = w.bad ? 'Checks: the workflow needs a fix' : `Checks: ${w.stages.map((stage) => workflowText([stage], w.names)).join(', then ')}`;
    const n = Number(f.parallel.trim() || String(defaults.maxParallel));
    const ask = [f.approveShell && 'commands', f.approveFiles && 'file changes'].filter(Boolean).join(' and ');
    return [
      gatesText, SANDBOX_TEXT[f.sandbox], f.sandbox !== 'host' && f.network && 'no network', PERMISSIONS_TEXT[f.permissions], f.permissions === 'ask' && ask && `asks before ${ask}`,
      n > 1 ? `up to ${n} milestones at once` : 'one milestone at a time', f.noPlan && 'no planning', f.lead && 'orchestrator leads',
    ].filter(Boolean).join(' · ');
  }

  function compute() {
    const w = workflowView();
    const demo = f.demo;
    const host = f.sandbox === 'host';
    const none = !scenarios.length;
    const approvalsDisabled = demo || f.permissions !== 'ask';
    return {
      open: shown,
      title,
      // what the task form shows: the host switch, and the acknowledgement while it is on
      task: task && { host: f.host, ack: f.host ? { kept: task.kept && f.trusted } : null, submitLabel: task.submitLabel },
      configError: control.configurationError
        ? `The server could not load its configuration: ${clip(control.configurationError, 300)}. Fix scranton.config.json in the workspace first; a run there fails until then.` : '',
      fields: f,
      requestCount: `${f.request.length} / ${REQUEST_MAX}`,
      requestOptional: demo,
      workspace: { readOnly: fixedWorkspace, hint: fixedWorkspace ? demo ? 'The sample belongs to this chat.' : 'The project folder shared by chats.' : WORKSPACE_HINT },
      options, advanced,
      optionsSummary: optionsSummary(w),
      workflow: w,
      parallelPlaceholder: String(defaults.maxParallel),
      sandboxDisabled: demo,
      trust: !demo && host ? { kept: keptTrust && host } : null,
      imageDisabled: demo || f.sandbox !== 'docker', imagePlaceholder: defaults.image,
      // the trusted host has no boundary that could hold the network back
      networkDisabled: demo || host,
      permissionsDisabled: demo, approvalsDisabled,
      timeoutDisabled: approvalsDisabled || !(f.approveShell || f.approveFiles),
      execNote: demo ? DEMO_NOTE : null,
      demoOffered: !none, scenarios,
      scenarioDisabled: !demo,
      error, invalid: [...invalid],
      foot,
      focus,
    };
  }

  function changed() {
    // the gates decide which roles need a model; the model picker follows every change
    const w = workflowView();
    models?.sync?.({ demo: f.demo, sandbox: f.sandbox, noPlan: f.noPlan, configured: control.models, gates: w.stages, agents: control.agents, names: w.names, task: Boolean(task) });
    snap = compute();
    for (const fn of listeners) fn();
  }

  // the rows say the human's choice now, not the configured gates
  function pickWorkflow() {
    configGates = null;
    const built = buildWorkflow(workflowChoice(), gateOrder(), customNames(control));
    // a choice without any gate, or with a stage out of range, is not kept: the next drawer would open on an error
    if (!built.error) store.set(WORKFLOW_KEY, JSON.stringify({ stages: stagesOf(built.gates) }));
    invalid.delete('workflow');
    for (const g of gates) invalid.delete(`stage.${g.id}`);
    changed();
  }

  // After every poll: new rows for new gates, and the choice applied again when the catalog or the configuration
  // changed. A stored choice wins; it names the human's last usable pick, so re-applying it loses nothing kept.
  function adopt(next) {
    control = next;
    const rowsChanged = syncGateRows();
    const stored = storedChoice();
    const configured = stored ? null : configuredChoice(control.workflow, gateOrder());
    const key = JSON.stringify(stored ? 'stored' : configured);
    if (key !== adoptedKey || rowsChanged) {
      adoptedKey = key;
      showWorkflow(stored ?? configured ?? WORKFLOW_DEFAULT);
    }
    changed();
  }

  // key: the chat whose kept acknowledgement counts (null: a chat made for this run has none yet)
  function fillExecution(key = null) {
    // what the human set in Settings for this computer wins over the project's configuration
    const d = { ...executionDefaults(control), ...parseRunDefaults(store.get(RUN_DEFAULTS_KEY)) };
    defaults = { maxParallel: d.maxParallel, image: d.image };
    if (!parallelTouched || !f.parallel.trim()) {
      f = { ...f, parallel: String(d.maxParallel) };
      parallelTouched = false;
    }
    if (!sandboxTouched) {
      f = { ...f, sandbox: d.sandbox === 'host' ? 'host' : d.sandbox === 'docker' ? 'docker' : 'scranton' };
      // the acknowledgement belongs to a host the human sees; it is never given here
      if (f.sandbox !== 'host') f = { ...f, trusted: false };
    }
    if (!permissionsTouched) f = { ...f, permissions: permissionsDefault(control) };
    // asked once per chat: a chat that already ran on the trusted host does not ask again
    keptTrust = isTrusted(store, key);
    if (key !== trustFor) f = { ...f, trusted: false };
    trustFor = key;
    if (keptTrust && f.sandbox === 'host') f = { ...f, trusted: true };
    if (!networkTouched) f = { ...f, network: d.network === 'none' };
  }

  function fillScenarios() {
    // the aggregated GET /api/control (no team chat on screen) lists no scenarios: no demo is offered then
    if (!control.scenarios.length) f = { ...f, demo: false };
    const key = control.scenarios.join(',');
    if (key === scenariosKey) return;
    scenariosKey = key;
    scenarios = [...control.scenarios];
    const pick = [f.scenario, 'flaky', control.scenarios[0]].find((s) => control.scenarios.includes(s));
    f = { ...f, scenario: pick ?? '' };
  }

  // the field a message is about, as the drawer knows it
  const FOCUS = FIELD_IDS;
  const ADVANCED = new Set(['maxCycles', 'maxStalledCycles', 'milestoneTokenBudget', 'scenario', 'delayMs', 'lead']);
  const DISABLED = (field) => (field === 'scenario' || field === 'delayMs' ? !f.demo : field === 'sandboxImage' ? f.demo || f.sandbox !== 'docker' : field === 'sandboxNetwork' ? f.demo || f.sandbox === 'host' : false);

  syncGateRows();
  showWorkflow(storedChoice() ?? WORKFLOW_DEFAULT);
  adoptedKey = JSON.stringify(storedChoice() ? 'stored' : null);
  changed();

  return {
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    adopt,
    isOpen: () => shown,
    show() {
      shown = true;
      changed();
    },
    hide() {
      if (!shown) return;
      shown = false;
      changed();
    },
    requestClose: () => onClose?.(),
    // the drawer opens: target is { title, workspace } of a chat made for the run, or null for the chat on screen.
    // taskRun: { host } opens the task form instead, host being the chat's choice to run on this computer (which then
    // counts as acknowledged until it is switched off and on again).
    open({ target = null, workspace = null, request = '', chatKey = null, taskRun = null, sameChat = false } = {}) {
      title = target?.title ?? 'New run';
      task = taskRun ? { kept: Boolean(taskRun.host), hostEnabled: taskRun.hostEnabled, submitLabel: taskRun.submitLabel ?? 'Start task' } : null;
      if (task) f = { ...f, host: Boolean(taskRun.host), trusted: Boolean(taskRun.host) };
      const fixed = target ? target.workspace : workspace;
      fixedWorkspace = Boolean(fixed);
      if (fixed) f = { ...f, workspace: fixed };
      else if (!workspaceTouched || !f.workspace.trim()) {
        f = { ...f, workspace: control.workspace };
        workspaceTouched = false;
      }
      if (typeof request === 'string' && request.trim()) f = { ...f, request };
      if (!task) fillExecution(target && !sameChat ? null : chatKey);
      else if (!permissionsTouched) f = { ...f, permissions: permissionsDefault(control) };
      fillScenarios();
      error = '';
      invalid = new Set();
      models?.clearInvalid?.();
      options = false;
      advanced = false;
      want('f-request');
      changed();
    },
    fillExecution(key) {
      fillExecution(key);
      changed();
    },
    // The execution choices as the drawer holds them; a follow-up starts with the same ones.
    executionForm: () => ({
      maxCycles: f.cycles, maxStalledCycles: f.stalled, milestoneTokenBudget: f.budget,
      noPlan: f.noPlan, lead: f.lead, maxParallel: f.parallel,
      sandbox: f.sandbox, trustedHost: f.trusted,
      sandboxImage: f.image, sandboxNetwork: f.network ? 'none' : 'allow', workflow: workflowChoice(),
      approveShell: f.approveShell, approveFiles: f.approveFiles, approvalTimeout: f.approvalTimeout,
      permissions: f.permissions,
    }),
    workflowChoice,
    gateOrder,
    values: () => f,
    // the drawer holds the task form
    isTask: () => Boolean(task),
    syncTaskHost() {
      if (task?.kept && task.hostEnabled && !task.hostEnabled()) {
        task.kept = false;
        f = { ...f, host: false, trusted: false };
        changed();
      }
    },
    workspaceReadOnly: () => fixedWorkspace,
    clearError() {
      error = '';
      invalid = new Set();
      models?.clearInvalid?.();
      changed();
    },
    // fields: every input the message is about (several model selects); the first gets the focus
    error(message, field, fields = []) {
      error = message;
      const all = [...fields, field].filter(Boolean);
      const roles = all.filter((x) => x.startsWith('models.')).map((x) => x.slice(7));
      invalid = new Set(all.filter((x) => !x.startsWith('models.')));
      models?.markInvalid?.(roles);
      if (field) {
        // everything but the request lives in the Options fold or is answered there: a missing acknowledgement
        // opens it too, so the sandboxes its message offers are on screen
        if (field !== 'request') options = true;
        if (ADVANCED.has(field)) advanced = true;
        const to = field === 'workflow' ? (gates[0] ? `f-gate-${gates[0].id}` : null)
          : field.startsWith('stage.') ? `f-stage-${field.slice(6)}`
            : field.startsWith('models.') ? `f-model-${field.slice(7)}` : FOCUS[field];
        // a disabled input cannot take focus: the message is read instead
        want(to && !DISABLED(field) ? to : 'run-error');
      }
      changed();
    },
    // the footer: why Start cannot be pressed, and whether it can
    setFoot(next) {
      if (JSON.stringify(next) === JSON.stringify(foot)) return;
      foot = next;
      changed();
    },
    started() {
      f = { ...f, request: '' };
      changed();
    },
    setOptions(open) { options = open; changed(); },
    setAdvanced(open) { advanced = open; changed(); },
    // ------------------------------------------------------------ the view's changes
    set(name, value) {
      if (name === 'request') onRequest?.(value);
      if (name === 'workspace') workspaceTouched = true;
      if (name === 'parallel') parallelTouched = true;
      if (name === 'permissions') permissionsTouched = true;
      if (name === 'network') networkTouched = true;
      f = { ...f, [name]: value };
      // a lead needs a plan: ticking one of the two clears the other
      if (value === true && name === 'lead') f = { ...f, noPlan: false };
      if (value === true && name === 'noPlan') f = { ...f, lead: false };
      if (name === 'noPlan') invalid.delete('lead');
      invalid.delete({ cycles: 'maxCycles', stalled: 'maxStalledCycles', budget: 'milestoneTokenBudget', delay: 'delayMs', parallel: 'maxParallel', image: 'sandboxImage', approvalTimeout: 'approvalTimeout' }[name] ?? name);
      if (name === 'trusted') invalid.delete('trustedHost');
      // switched on, it asks again: an acknowledgement given before is not carried over
      if (name === 'host') {
        f = { ...f, trusted: false };
        if (task) task = { ...task, kept: false };
        invalid.delete('trustedHost');
        if (value) want('f-trusted');
      }
      changed();
    },
    setSandbox(v) {
      sandboxTouched = true;
      f = { ...f, sandbox: v, trusted: v === 'host' ? (keptTrust ? true : f.trusted) : false };
      invalid.delete('sandbox');
      if (v === 'host' && !keptTrust) want('f-trusted');
      changed();
    },
    setGate(id, on) {
      gates = gates.map((g) => (g.id === id ? { ...g, on } : g));
      pickWorkflow();
    },
    setStage(id, stage) {
      gates = gates.map((g) => (g.id === id ? { ...g, stage } : g));
      pickWorkflow();
    },
  };
}

// The Pipeline part of the New run drawer without the DOM: the engine choice for a new chat and the pipeline form
// (task, demo, setup and checks with detection, the sandbox and its image build, models, execution and approval).
// The run drawer island renders the snapshot; the team fields are hidden while the engine is Pipeline.
import { engineHint, routePrompt, selectEngine } from './engine-selection.js';
import { request } from './request.js';
import { postJson, store } from './control-panel.js';
import {
  parseEngineInfo, modelGroups, parseModelValue, hasSupportedModel, parseDetect, buildRunBody, runErrorField, detectUrl, sandboxView, demoScenario,
  sandboxStates, sandboxBlock, strictSetupText, networkPolicy, ROLES, CHECK_KINDS, CHECKS_MAX, SETUP_MAX, TASK_MAX_BYTES, SANDBOX_POLL_MS, BUILD_URL,
  PIPELINE_MODELS_KEY, byteLength, storedPlannerPick, sandboxPending, SANDBOX_CHECK_POLLS,
} from './pipeline-model.js';

const MODELS_KEY = PIPELINE_MODELS_KEY;
export const ENGINE_HINT = 'Review the plan, run project checks and approve delivery.';
export const MODELS_NOTE = "Every model of a signed-in account or API key can be used. Models marked via Scranton are answered through Scranton's own sign-in on this computer.";
const QUIET = Object.freeze({ text: '', tone: '' });
const FRESH = Object.freeze({ replans: '1', parallel: '2', grounding: 'enforce', guidance: false, approval: 'always', delivery: 'apply', scenario: 'basic' });

async function engineInfo(signal) {
  const { status, ok, data } = await request('/api/pipeline', { signal });
  if (status === 404 || (ok && typeof data?.available === 'boolean')) return { info: parseEngineInfo(data, status) };
  return { error: status === 0 ? 'The server did not answer. Check the connection and retry.'
    : 'Could not check Pipeline availability. Retry or select Team.' };
}

function storedModels() {
  try {
    const v = JSON.parse(store.get(MODELS_KEY) ?? '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

// timers: setTimeout/clearTimeout for the image build and pending probe poll (tests pass fakes). onPlanner(): the
// planner pick the next run would send (plannerPick) may have changed
export function createPipelineFormStore({ timers = globalThis, onPlanner = null } = {}) {
  const listeners = new Set();
  let isOpen = false;
  let info = null;
  let probing = false, probeError = '', probe = null;
  let scan = null;
  let version = 0;
  let project = null;
  let choice = false;
  let fixed = false;
  let engine = 'team';
  // { key, id, kind, command, required, reason, error }; setup rows have network instead of kind and required
  let rows = [];
  let setupRows = [];
  // the non-blank rows of the last build, in the order the server numbers them
  let sent = { checks: [], setup: [] };
  let rowSeq = 0;
  let rowsTouched = false;
  let detectedFor = null;
  let detectGen = 0;
  let detecting = null;
  let rowVersion = 0;
  let modelsKey = '';
  // 'scranton' | 'docker' | 'host' as the human last picked it, and Block network (strict); kept across drawer
  // sessions, unlike the acknowledgement. Nothing else ever moves them.
  let sandboxPick = null;
  let strictPick = false;
  let enginePick = 'auto';
  // the chat on screen already ran on the trusted host: its acknowledgement is given
  let kept = false;
  let building = false;
  let buildError = '';
  // the server's 409 about the sandbox, shown in the sandbox line instead of the probe
  let refused = '';
  let pollTimer = 0;
  let checkPolls = 0;
  // the Evidence checks choice while a scenario that needs Enforce holds the select; null when it is free
  let groundingHeld = null;
  let checksStatus = QUIET;
  let f = { task: '', demo: false, sandbox: 'scranton', strict: false, image: '', trust: false, ...FRESH, models: Object.fromEntries(ROLES.map((r) => [r, ''])) };
  let invalid = new Set();
  let focus = { to: null, seq: 0 };
  let snap = null;

  const want = (to) => { focus = { to, seq: focus.seq + 1 }; };
  const windowsMode = () => (f.strict ? 'strict' : 'low');
  const filled = (r) => Boolean(r.id.trim() || r.command.trim());
  const rowValue = (r) => (r.type === 'setup'
    ? { id: r.id, command: r.command, network: r.network }
    : { id: r.id, kind: r.kind, command: r.command, required: r.required });

  function row(type, c = {}) {
    const n = ++rowSeq;
    const base = { key: `pf-${type}-${n}`, type, id: c.id ?? '', command: c.command ?? '', reason: c.reason ?? '', error: '' };
    return type === 'setup' ? { ...base, network: c.network === true } : { ...base, kind: CHECK_KINDS.includes(c.kind) ? c.kind : 'test', required: c.required !== false };
  }

  function modelOptions() {
    const providers = info?.providers ?? [];
    return [{ value: '', label: providers.length ? 'Choose a model' : 'No model available' }, ...modelGroups(providers).map((g) => ({
      type: 'section', title: g.label, disabled: g.disabled,
      options: g.options.map((o) => ({ value: o.value, label: o.text, disabled: o.disabled || g.disabled })),
    }))];
  }

  function compute() {
    const ok = Boolean(info?.available);
    const needsProbe = fixed || (choice && (enginePick === 'pipeline' || (enginePick === 'auto' && selectEngine(f.task, true) === 'pipeline')));
    const demo = f.demo;
    const docker = f.sandbox === 'docker';
    const v = sandboxView(info?.sandbox ?? null, { buildError });
    const policy = networkPolicy(f.sandbox, windowsMode(), info?.native);
    const states = sandboxStates(info, { windowsMode: windowsMode() });
    const enforced = demo && demoScenario(f.scenario).enforce === true;
    const providers = info?.providers ?? [];
    const label = (list, word) => list.map((r, i) => ({ ...r, word, n: i + 1, what: r.id.trim() || `${i + 1}`, invalid: [...invalid].filter((k) => k.startsWith(`${r.key}.`)).map((k) => k.slice(r.key.length + 1)) }));
    return {
      open: isOpen,
      project,
      engine,
      checking: needsProbe && probing,
      probeError: needsProbe ? probeError : '',
      choice: choice ? { preference: enginePick, pending: probing, pipelineDisabled: !ok && enginePick !== 'pipeline',
        automatic: engineHint(f.task, info?.available),
        hint: probeError || (!info ? 'Checking availability…' : ok ? ENGINE_HINT : 'Unavailable. ' + info.reason) } : null,
      unavailable: engine === 'pipeline' && info && !ok ? `The Pipeline engine is not available: ${info.reason}` : '',
      task: f.task, taskCount: `${byteLength(f.task)} / ${TASK_MAX_BYTES} bytes`, taskOptional: demo,
      demo, scenario: f.scenario, scenarioHint: demoScenario(f.scenario).hint,
      setup: label(setupRows, 'setup command'), setupNote: setupRows.length ? policy.setup : '', setupAddDisabled: demo || setupRows.length >= SETUP_MAX,
      checks: label(rows, 'check'), checkAddDisabled: demo || rows.length >= CHECKS_MAX, detectDisabled: demo || !ok || Boolean(detecting),
      detecting: Boolean(detecting) && !demo,
      checksStatus,
      sandbox: f.sandbox, strict: f.strict, native: f.sandbox === 'scranton',
      strictHint: policy.strictHint, checksOffline: policy.checksOffline,
      strictSetup: !demo && f.sandbox === 'scranton' && f.strict ? strictSetupText(setupRows.map(rowValue)) : '',
      states: { scranton: states.scranton, strict: states.strict, docker: states.docker },
      sandboxStatus: { text: refused || (docker ? v.line : ''), tone: refused ? 'error' : docker ? v.tone : '' },
      build: { shown: docker && v.build !== 'hidden', label: v.build === 'running' ? 'Building...' : 'Build sandbox image', disabled: v.build === 'running' || building },
      buildTail: docker && v.tail.trim() ? v.tail : '',
      image: { shown: docker, value: f.image, placeholder: info?.dockerImage ?? '', hint: info?.dockerImage ? `optional, default ${info.dockerImage}` : 'optional' },
      trust: !demo && f.sandbox === 'host' ? { checked: f.trust, kept: kept && f.sandbox === 'host' } : null,
      trustDemo: demo && f.sandbox === 'host',
      replans: f.replans, parallel: f.parallel, execDisabled: demo,
      grounding: f.grounding, groundingHeld: enforced, guidance: f.guidance,
      models: Object.fromEntries(ROLES.map((r) => [r, f.models[r]])), modelOptions: modelOptions(),
      needsAccount: Boolean(info && !hasSupportedModel(providers)),
      modelsNote: info && !hasSupportedModel(providers) ? 'No model is available yet. Sign in or add a provider under Accounts. The demo needs none.' : MODELS_NOTE,
      approval: f.approval, delivery: f.delivery,
      invalid: [...invalid].filter((k) => !k.startsWith('pf-')),
      focus,
    };
  }

  function changed() {
    snap = compute();
    for (const fn of listeners) fn();
  }

  // ------------------------------------------------------------ engine
  function setEngine(next) {
    if (next !== engine) {
      want(null);
      invalid.clear();
      refused = '';
      rows = rows.map(r => ({ ...r, error: '' }));
      setupRows = setupRows.map(r => ({ ...r, error: '' }));
    }
    engine = next;
    if (next === 'pipeline') {
      applyDemo();
      detect();
    }
    changed();
  }

  function selectedEngine() {
    if (fixed) return 'pipeline';
    if (!choice) return 'team';
    return enginePick === 'auto' ? selectEngine(f.task, info?.available ?? true) : enginePick;
  }

  function renderAvailability() {
    const next = selectedEngine();
    if (next !== engine) setEngine(next);
  }

  async function loadInfo({ background = false } = {}) {
    probe?.abort();
    const mine = probe = new AbortController();
    if (!background) {
      probing = true;
      probeError = '';
      changed();
    }
    const result = await engineInfo(mine.signal);
    if (mine !== probe) return;
    probe = null;
    probing = false;
    probeError = result.error ?? '';
    if (!result.info) { changed(); return; }
    info = result.info;
    renderAvailability();
    fillModels();
    let found = null;
    if (engine === 'pipeline') {
      applyDemo();
      found = detect();
    }
    changed();
    schedulePoll();
    await found;
  }

  // ------------------------------------------------------------ sandbox availability and the image build
  function schedulePoll() {
    timers.clearTimeout(pollTimer);
    pollTimer = 0;
    if (!isOpen) return;
    if (info?.sandbox?.build?.state !== 'running') {
      if (!sandboxPending(info) || checkPolls >= SANDBOX_CHECK_POLLS) return;
      checkPolls += 1;
    }
    pollTimer = timers.setTimeout(() => {
      pollTimer = 0;
      if (isOpen) loadInfo({ background: true });
    }, SANDBOX_POLL_MS);
  }

  function clearRefused() {
    if (!refused) return;
    refused = '';
    invalid.delete('image');
    invalid.delete('sandbox');
  }

  // the human changed the sandbox: a refusal or a blocked start was about the old choice
  function sandboxChanged() {
    invalid.delete('sandbox');
    clearRefused();
    changed();
  }

  async function buildImage() {
    if (building || info?.sandbox?.build?.state === 'running') return;
    building = true;
    buildError = '';
    refused = '';
    changed();
    const r = await postJson(BUILD_URL, {});
    building = false;
    // 409: a build is already running; either way the next probe shows it
    if ((r.ok || r.status === 409) && info?.sandbox?.known) {
      info.sandbox = { ...info.sandbox, build: { state: 'running', startedAt: null, finishedAt: null, tail: info.sandbox.build?.state === 'running' ? info.sandbox.build.tail : '' } };
    } else if (!r.ok) {
      buildError = r.status === 404 ? 'this server cannot build it.' : r.error || `HTTP ${r.status}`;
    }
    changed();
    schedulePoll();
  }

  // ------------------------------------------------------------ models
  function fillModels() {
    const providers = info?.providers ?? [];
    const key = JSON.stringify(providers);
    if (key === modelsKey) return;
    modelsKey = key;
    const stored = storedModels();
    f = { ...f, models: Object.fromEntries(ROLES.map((role) => {
      const prev = f.models[role] || stored[role] || '';
      return [role, parseModelValue(prev, providers) ? prev : ''];
    })) };
    // a stored pick the server no longer offers is dropped from the select, not from storage
    onPlanner?.();
  }

  function keepModels() {
    store.set(MODELS_KEY, JSON.stringify(Object.fromEntries(ROLES.map((r) => [r, f.models[r]]))));
    onPlanner?.();
  }

  // What build() would send as the planner: the select once it is filled, before that the stored pick it starts from
  function plannerPick() {
    if (!modelsKey) return storedPlannerPick(store.get(MODELS_KEY));
    return parseModelValue(f.models.planner, info?.providers ?? []);
  }

  // ------------------------------------------------------------ setup and checks
  function setRows(checks, setup) {
    rows = checks.map((c) => row('check', c));
    setupRows = setup.map((c) => row('setup', c));
  }

  function status(text, tone = '') {
    checksStatus = { text, tone };
  }

  function detect({ force = false } = {}) {
    if (!project || !info?.available || f.demo) return;
    if (detecting) return detecting;
    if (!force && (detectedFor === project || rowsTouched)) return;
    const mine = ++detectGen;
    const before = rowVersion;
    status('Looking for checks in the project...', 'busy');
    // A route change and the availability response can both request this
    // scan. Only the current project and an unchanged draft may adopt it.
    scan = new AbortController();
    detecting = request(detectUrl(project), { body: {}, signal: scan.signal }).then(r => {
      if (mine !== detectGen) return;
      detecting = scan = null;
      if (before !== rowVersion) {
        status('Kept your edits. Detect again to replace them with project suggestions.');
      } else {
        detectedFor = r.ok && parseDetect(r.data) ? project : null;
        applySuggestions({ ...r, error: r.status === 0 ? 'the server did not answer' : r.data?.error });
      }
      changed();
    });
    changed();
    return detecting;
  }

  function applySuggestions(r) {
    const found = r.ok ? parseDetect(r.data) : null;
    if (!found) {
      status(r.status === 404 ? 'This server cannot detect checks yet. Add them by hand.' : `Checks could not be detected: ${r.error ?? 'unexpected answer'}`, 'error');
      if (!rows.length) setRows([{}], setupRows.map(rowValue));
      return;
    }
    rowsTouched = false;
    setRows(found.checks.length ? found.checks : [{}], found.setup);
    const n = found.checks.length;
    const s = found.setup.length;
    const setupText = `${s} setup command${s === 1 ? '' : 's'}`;
    status(n
      ? `${s ? `${setupText} and ` : ''}${n} check${n === 1 ? '' : 's'} suggested from the project files. Edit or remove what does not fit.`
      : `${s ? `${setupText} suggested, but no checks` : 'No checks'} were detected. Add the commands that prove the change works; without checks nothing is verified automatically.`);
  }

  // ------------------------------------------------------------ demo
  // the demo honours the evidence checks, but a scenario that needs Enforce holds the select
  function applyDemo() {
    const enforced = f.demo && demoScenario(f.scenario).enforce === true;
    if (enforced && groundingHeld === null) {
      groundingHeld = f.grounding;
      f = { ...f, grounding: 'enforce' };
    } else if (!enforced && groundingHeld !== null) {
      f = { ...f, grounding: groundingHeld };
      groundingHeld = null;
    }
    if (f.sandbox !== 'host' && f.trust) f = { ...f, trust: false };
  }

  // fromServer: the server numbers only the rows that were sent
  function rowOf(field, fromServer) {
    const m = /^(checks|setup)\.(\d+)\.(id|command|network)$/.exec(field ?? '');
    if (!m) return null;
    const list = fromServer ? sent[m[1]] : m[1] === 'setup' ? setupRows : rows;
    const r = list[Number(m[2])] ?? null;
    return r && m[3] in r ? { row: r, part: m[3] } : null;
  }

  const FIELD_FOCUS = { task: 'pf-task', trustHost: 'pf-trust', image: 'pf-image' };
  function fieldTarget(field) {
    if (choice && field === 'task') return { key: 'task', focus: 'f-request' };
    if (FIELD_FOCUS[field]) return { key: field === 'trustHost' ? 'trust' : field, focus: FIELD_FOCUS[field] };
    if (field === 'sandbox') return { key: 'sandbox', focus: `pf-${f.sandbox}` };
    if (field?.startsWith('models.') && ROLES.includes(field.slice(7))) return { key: field, focus: `pf-model-${field.slice(7)}` };
    return null;
  }

  function setRowField(type, key, name, value) {
    const update = (list) => list.map((r) => (r.key === key ? { ...r, [name]: value, error: '' } : r));
    if (type === 'setup') setupRows = update(setupRows);
    else rows = update(rows);
    rowVersion++;
    rowsTouched = true;
    for (const k of [...invalid]) if (k.startsWith(`${key}.`)) invalid.delete(k);
    changed();
  }

  snap = compute();
  return {
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    // choice: a new chat, so Team or Pipeline may be picked; fixed: a pipeline chat's next run;
    // task: what the Chat composer holds, for the task field.
    // -> a promise that settles once the engine info and the project's checks are in (the Chat composer starts a
    //    run with the form's choices without showing the drawer, and waits for it)
    // trusted: this chat already ran on the trusted host, so its acknowledgement is given (asked once per chat)
    open({ choice: canChoose = false, fixed: isFixed = false, project: p = null, task = '', trusted = false, shown = true } = {}) {
      want(null);
      choice = canChoose && !isFixed;
      fixed = isFixed;
      version++;
      probe?.abort();
      probe = null;
      probing = false;
      probeError = '';
      isOpen = shown;
      if (p !== project) {
        scan?.abort();
        detectGen++;
        detecting = null;
        checksStatus = QUIET;
        rowsTouched = false;
        detectedFor = null;
        rows = [];
        setupRows = [];
      }
      project = p;
      // the Scranton sandbox unless the human picked another one; a chat asks for the host acknowledgement once (trust.js)
      kept = trusted === true;
      const pick = sandboxPick ?? 'scranton';
      f = { ...f, demo: shown && f.demo, sandbox: pick, strict: strictPick, trust: kept && pick === 'host', grounding: 'enforce', guidance: false };
      enginePick = 'auto';
      if (choice || (fixed && task.trim())) f = { ...f, task };
      invalid = new Set();
      buildError = '';
      refused = '';
      checkPolls = 0;
      groundingHeld = null;
      engine = selectedEngine();
      if (engine === 'pipeline') applyDemo();
      changed();
      if (engine === 'pipeline') detect();
      if (!choice && !fixed) return Promise.resolve();
      return loadInfo();
    },
    close() {
      version++;
      isOpen = false;
      probe?.abort();
      probe = null;
      probing = false;
      if (detecting) {
        scan?.abort();
        detectGen++;
        detecting = scan = null;
        checksStatus = QUIET;
      }
      timers.clearTimeout(pollTimer);
      pollTimer = 0;
      changed();
    },
    routeHint: task => engineHint(task, info?.available),
    retryInfo: () => loadInfo(),
    async route(task) {
      const current = version;
      let error;
      const selected = await routePrompt(task, async () => {
        const result = await engineInfo();
        error = result.error;
        return result.info?.available;
      });
      if (current !== version) return { error: 'Run options changed. Review them before sending again.' };
      return error ? { error } : selected;
    },
    active: () => engine === 'pipeline',
    plannerPick,
    focus() {
      want(choice ? 'f-request' : 'pf-task');
      changed();
    },
    // over: { task, demo } from the Chat composer, which has its own task field and never starts a demo
    build(over = {}) {
      if (detecting && !(over.demo ?? f.demo)) return { error: 'Still looking for project checks. Wait for detection to finish.' };
      rows = rows.map((r) => ({ ...r, error: '' }));
      setupRows = setupRows.map((r) => ({ ...r, error: '' }));
      if (snap.checking || snap.probeError) return { error: snap.probeError || 'Checking Pipeline availability…' };
      if (engine === 'pipeline' && info && !info.available) return { error: `The Pipeline engine is not available: ${info.reason}` };
      sent = { checks: rows.filter(filled), setup: setupRows.filter(filled) };
      clearRefused();
      const sandbox = f.sandbox;
      changed();
      return buildRunBody({
        task: over.task ?? f.task, demo: over.demo ?? f.demo, demoScenario: f.scenario, delivery: f.delivery,
        sandbox, windowsMode: windowsMode(), unavailable: sandboxBlock(info, { sandbox, windowsMode: windowsMode(), image: f.image }),
        image: f.image, trustHost: f.trust,
        replans: f.replans, parallelSteps: f.parallel, grounding: f.grounding, guidance: f.guidance,
        setup: setupRows.map(rowValue),
        checks: rows.map(rowValue),
        models: Object.fromEntries(ROLES.map((r) => [r, parseModelValue(f.models[r], info?.providers ?? [])])),
        approvals: f.approval,
      });
    },
    // -> true when the message is shown next to its row (the drawer's error line then stays empty)
    markInvalid(field, message = '', { fromServer = false } = {}) {
      const hit = rowOf(field, fromServer);
      if (hit) {
        invalid.add(`${hit.row.key}.${hit.part}`);
        const atRow = Boolean(message);
        if (atRow) {
          const update = (list) => list.map((r) => (r.key === hit.row.key ? { ...r, error: message } : r));
          if (hit.row.type === 'setup') setupRows = update(setupRows);
          else rows = update(rows);
        }
        want(`${hit.row.key}-${hit.part === 'command' ? 'cmd' : hit.part}`);
        changed();
        return atRow;
      }
      const t = fieldTarget(field);
      if (!t) return false;
      invalid.add(t.key);
      want(t.focus);
      changed();
      return false;
    },
    errorField: runErrorField,
    // A 409 about the sandbox (the image is missing, Docker is gone, the Scranton sandbox is unavailable after the
    // server's fresh probe) is said in the sandbox line. -> true when shown there
    sandboxRefused(r) {
      if (r?.status !== 409 || !/\bimage\b|docker|sandbox/i.test(r.error ?? '')) return false;
      refused = r.error;
      const docker = f.sandbox === 'docker';
      invalid.add(docker ? 'image' : 'sandbox');
      want(docker ? 'pf-image' : 'pf-sandbox-status');
      changed();
      return true;
    },
    started() {
      f = { ...f, task: '' };
      changed();
    },
    // ------------------------------------------------------------ the view's changes
    pickEngine(next) {
      if (next === 'pipeline' && !info?.available) return;
      enginePick = next;
      setEngine(selectedEngine());
    },
    setTask(text) {
      f = { ...f, task: text };
      invalid.delete('task');
      renderAvailability();
      changed();
    },
    setDemo(on) {
      f = { ...f, demo: on };
      applyDemo();
      changed();
      if (!on) detect();
    },
    setScenario(v) {
      f = { ...f, scenario: v };
      applyDemo();
      changed();
    },
    setSandbox(v) {
      sandboxPick = v;
      f = { ...f, sandbox: v, trust: v === 'host' ? kept || f.trust : false };
      applyDemo();
      if (v === 'host' && !kept && !f.demo) want('pf-trust');
      sandboxChanged();
    },
    setStrict(on) {
      strictPick = on;
      f = { ...f, strict: on };
      sandboxChanged();
    },
    setImage(v) {
      f = { ...f, image: v };
      clearRefused();
      changed();
    },
    setTrust(on) {
      f = { ...f, trust: on };
      invalid.delete('trust');
      changed();
    },
    // replans, parallel, grounding, guidance, approval, delivery
    setField(name, value) {
      f = { ...f, [name]: value };
      changed();
    },
    setModel(role, value) {
      f = { ...f, models: { ...f.models, [role]: value } };
      invalid.delete(`models.${role}`);
      keepModels();
      changed();
    },
    useForAll() {
      const v = f.models.planner;
      if (!v) {
        want('pf-model-planner');
        return changed();
      }
      f = { ...f, models: Object.fromEntries(ROLES.map((r) => [r, v])) };
      keepModels();
      changed();
    },
    addRow(type) {
      const setup = type === 'setup';
      if ((setup ? setupRows : rows).length >= (setup ? SETUP_MAX : CHECKS_MAX)) return;
      const r = row(type);
      if (setup) setupRows = [...setupRows, r];
      else rows = [...rows, r];
      rowVersion++;
      rowsTouched = true;
      want(`${r.key}-id`);
      changed();
    },
    removeRow(type, key) {
      const setup = type === 'setup';
      const list = setup ? setupRows : rows;
      const i = list.findIndex((r) => r.key === key);
      const rest = list.filter((r) => r.key !== key);
      if (setup) setupRows = rest;
      else rows = rest;
      rowVersion++;
      rowsTouched = true;
      want(rest[Math.min(i, rest.length - 1)] ? `${rest[Math.min(i, rest.length - 1)].key}-id` : setup ? 'pf-setup-add' : 'pf-check-add');
      changed();
    },
    setRow: setRowField,
    detectAgain: () => detect({ force: true }),
    buildImage,
  };
}

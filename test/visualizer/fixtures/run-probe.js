// The New run drawer as its tests read it: the drawer's elements by id, answered from run-form-store.js,
// model-picker-store.js and pipeline-form-store.js; anything else from the page's fake DOM. Focus follows the stores'
// requests as the island moves it (visualizer/src/run/run-drawer.jsx); run-island.test.js checks the island itself.
import { FIELD_IDS } from '../../../visualizer/public/js/run-form-store.js';

function node(fields) {
  const base = {
    hidden: false, textContent: '', disabled: false, dataset: {}, childNodes: [], title: '', attrs: {},
    getAttribute(k) { return this.attrs[k] ?? null; },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    removeAttribute(k) { delete this.attrs[k]; },
    async fire() {},
    focus() { globalThis.document.activeElement = this; },
    isConnected: true,
  };
  return Object.defineProperties(base, Object.getOwnPropertyDescriptors(fields));
}
const attr = (map) => function getAttribute(k) { const v = map()[k]; return v === undefined || v === null || v === false ? null : String(v); };

// a select's options as the old <select> held them: the default first, then one group per provider
const optionNodes = (options) => (options ?? []).map((o) => (o.type === 'section'
  ? { label: o.title, disabled: o.disabled, childNodes: o.options.map((x) => ({ value: x.value, textContent: x.label, disabled: x.disabled })) }
  : { value: o.value, textContent: o.label ?? o, disabled: o.disabled }));

export function runProbe({ form, picker = null, pipe = null, submit = null }, page$) {
  const s = () => form.snapshot();
  const f = () => s().fields;
  const m = () => picker?.snapshot() ?? { shown: false, rows: [] };
  const p = () => pipe?.snapshot() ?? null;
  const inv = (key) => s().invalid.includes(key);
  const pinv = (key) => Boolean(p()?.invalid.includes(key));
  const cache = new Map();
  const ERROR_KEY = Object.fromEntries(Object.entries(FIELD_IDS).map(([k, id]) => [id, k]));

  const text = (get, hiddenWhenEmpty = false) => node({ get textContent() { return get() ?? ''; }, get hidden() { return hiddenWhenEmpty ? !get() : false; } });
  const shown = (get) => node({ get hidden() { return !get(); } });
  const button = (disabled, act, extra = {}) => Object.defineProperties(node({ get disabled() { return Boolean(disabled()); }, fire: async (type) => (type === 'click' ? act() : undefined) }),
    Object.getOwnPropertyDescriptors(extra));
  // a text field: writes go straight to the store, as the island's onChange does
  const input = (get, set, { disabled = () => false, invalid = () => false, extra = {} } = {}) => Object.defineProperties(node({
    get value() { return get() ?? ''; },
    set value(v) { set(v); },
    // an input or change event hands the value on again, as the island's onChange does
    async fire(type) { if (type === 'input' || type === 'change') set(get() ?? ''); },
    get disabled() { return Boolean(disabled()); },
    getAttribute: (k) => (k === 'aria-invalid' && invalid() ? 'true' : null),
  }), Object.getOwnPropertyDescriptors(extra));
  const box = (get, set, { disabled = () => false, invalid = () => false, hidden = () => false } = {}) => node({
    get checked() { return Boolean(get()); },
    set checked(v) { set(Boolean(v)); },
    get disabled() { return Boolean(disabled()); },
    get hidden() { return Boolean(hidden()); },
    getAttribute: (k) => (k === 'aria-invalid' && invalid() ? 'true' : null),
  });
  // a radio button: ticking it picks it; unticking the others is what the group does by itself
  const radio = (get, pick, { disabled = () => false, invalid = () => false, extra = {} } = {}) => Object.defineProperties(node({
    get checked() { return Boolean(get()); },
    set checked(v) { if (v && !get()) pick(); },
    get disabled() { return Boolean(disabled()); },
    getAttribute: (k) => (k === 'aria-invalid' && invalid() ? 'true' : null),
  }), Object.getOwnPropertyDescriptors(extra));

  const teamField = (id, name) => input(() => f()[name], (v) => form.set(name, v), {
    disabled: () => ({ 'f-scenario': s().scenarioDisabled, 'f-delay': s().scenarioDisabled, 'f-image': s().imageDisabled, 'f-approve-timeout': s().timeoutDisabled })[id],
    invalid: () => inv(ERROR_KEY[id]),
    extra: {
      get readOnly() { return id === 'f-workspace' && s().workspace.readOnly; },
      get placeholder() { return id === 'f-parallel' ? s().parallelPlaceholder : id === 'f-image' ? s().imagePlaceholder : ''; },
      get childNodes() { return id === 'f-scenario' ? optionNodes(s().scenarios) : []; },
      get selectedOptions() { return []; },
    },
  });
  const teamBox = (id, name, disabled = () => false, hidden = () => false) => box(() => f()[name], (v) => form.set(name, v), { disabled, hidden, invalid: () => inv(ERROR_KEY[id]) });

  const pipeRow = (key) => [...(p()?.setup ?? []), ...(p()?.checks ?? [])].find((r) => r.key === key) ?? null;
  function rowNode(key, part) {
    const r = () => pipeRow(key);
    const type = key.startsWith('pf-setup-') ? 'setup' : 'check';
    const bad = (name) => Boolean(r()?.invalid.includes(name));
    const off = () => Boolean(p()?.demo);
    if (part === 'id' || part === 'cmd') {
      const name = part === 'id' ? 'id' : 'command';
      return input(() => r()?.[name], (v) => pipe.setRow(type, key, name, v), {
        disabled: off, invalid: () => bad(name),
        extra: { getAttribute(k) { if (k === 'aria-invalid') return bad(name) ? 'true' : null; if (k === 'aria-describedby') return bad(name) && r()?.error ? `${key}-error` : null; if (k === 'aria-label') return `${name === 'id' ? 'Id' : 'Command'} of ${r()?.word} ${r()?.n}`; return null; } },
      });
    }
    if (part === 'network' || part === 'required') return box(() => r()?.[part], (v) => pipe.setRow(type, key, part, v), { disabled: off, invalid: () => bad(part) });
    if (part === 'kind') return input(() => r()?.kind, (v) => pipe.setRow(type, key, 'kind', v), { disabled: off });
    if (part === 'remove') return button(off, () => pipe.removeRow(type, key), { getAttribute: (k) => (k === 'aria-label' ? `Remove ${r()?.word} ${r()?.what}` : null) });
    if (part === 'error') return node({ id: `${key}-error`, className: 'form-status pf-row-error', get textContent() { return r()?.error ?? ''; } });
    return null;
  }
  const rowList = (list) => node({ get childNodes() { return (p()?.[list] ?? []).map((r) => ({ key: r.key, dataset: { key: r.key } })); } });
  const pipeSelect = (name, disabled = () => false) => input(() => p()?.[name], (v) => pipe.setField(name, v), { disabled });
  const tone = (get) => node({ get textContent() { return get()?.text ?? ''; }, get dataset() { return { tone: get()?.tone ?? '' }; } });

  const els = {
    'run-dialog': () => node({
      get open() { return s().open; },
      close: () => form.requestClose(),
      async fire(type, ev = {}) { if (type === 'close' || type === 'cancel' || (type === 'click' && ev.target === this)) form.requestClose(); },
      showModal() {},
      querySelectorAll: () => [],
      contains: (n) => Boolean(n && [...cache.values()].includes(n)),
    }),
    'run-form': () => node({
      get dataset() { return { engine: p()?.engine ?? 'team' }; },
      async fire(type) { if (type === 'submit') return submit?.(); },
      async dispatch() { return submit?.(); },
      requestSubmit: () => submit?.(),
      querySelectorAll: () => [],
    }),
    'run-dialog-title': () => text(() => s().title),
    'run-error': () => text(() => s().error, true),
    'run-busy': () => text(() => s().foot.block, true),
    'run-submit': () => node({ get disabled() { return s().foot.submitDisabled; }, get textContent() { return s().foot.submitting ? 'Starting...' : 'Start run'; } }),
    'run-options': () => node({ get open() { return s().options; }, set open(v) { form.setOptions(v); } }),
    'run-advanced': () => node({ get open() { return s().advanced; }, set open(v) { form.setAdvanced(v); } }),
    'run-options-summary': () => text(() => s().optionsSummary),
    'config-error': () => text(() => s().configError, true),
    'f-request-count': () => text(() => s().requestCount),
    'f-request-opt': () => shown(() => s().requestOptional),
    'f-workspace-hint': () => text(() => s().workspace.hint),
    'exec-note': () => text(() => s().execNote ?? 'With Docker, its availability is checked when the run starts; run scranton doctor to check it first.'),
    'exec-fields': () => node({ get dataset() { return { demo: String(f().demo) }; } }),
    'workflow-fields': () => node({ get dataset() { return { demo: String(s().workflow.demo) }; } }),
    'f-gate-list': () => node({ get childNodes() { return s().workflow.rows.map((g) => ({ dataset: { gate: g.id }, title: g.description })); } }),
    'f-gates-summary': () => node({ get textContent() { return s().workflow.summary.text; }, get dataset() { return { tone: s().workflow.summary.tone }; } }),
    'f-gates-config': () => text(() => s().workflow.note, true),
    'f-trust-row': () => shown(() => s().trust),
    'f-trust-kept': () => shown(() => s().trust?.kept),
    'f-demo-row': () => shown(() => s().demoOffered),
    'demo-fields': () => node({ get hidden() { return !s().demoOffered; }, get dataset() { return { disabled: String(s().scenarioDisabled) }; } }),
    'f-demo-none': () => shown(() => !s().demoOffered),
    'docker-fields': () => node({ get dataset() { return { disabled: String(s().imageDisabled) }; } }),
    'f-approve-wait': () => node({ get dataset() { return { disabled: String(s().timeoutDisabled) }; } }),
    'f-noplan': () => teamBox('f-noplan', 'noPlan'),
    'f-lead': () => teamBox('f-lead', 'lead'),
    'f-demo': () => teamBox('f-demo', 'demo', () => false, () => !s().demoOffered),
    'f-network': () => teamBox('f-network', 'network', () => s().networkDisabled),
    'f-approve-shell': () => teamBox('f-approve-shell', 'approveShell', () => s().approvalsDisabled),
    'f-approve-files': () => teamBox('f-approve-files', 'approveFiles', () => s().approvalsDisabled),
    'f-trusted': () => box(() => f().trusted, (v) => form.set('trusted', v), { invalid: () => inv('trustedHost'), hidden: () => !s().trust }),
    // models
    'model-fields': () => node({ get hidden() { return !m().shown; }, get dataset() { return { demo: String(Boolean(m().demo)) }; } }),
    'models-status': () => text(() => m().status, true),
    'models-note': () => text(() => m().note),
    'models-docker-note': () => text(() => m().docker, true),
    'models-plan': () => text(() => m().plan, true),
    'models-signin': () => shown(() => m().signin),
    'models-accounts': () => button(() => false, () => picker.openAccounts(), { get hidden() { return !m().signin?.canOpen; } }),
    // pipeline
    'f-engine': () => shown(() => p()?.choice),
    'f-engine-auto': () => radio(() => p()?.choice?.preference === 'auto', () => pipe.pickEngine('auto')),
    'f-engine-team': () => radio(() => p()?.choice?.preference === 'team', () => pipe.pickEngine('team')),
    'f-engine-pipeline': () => radio(() => p()?.choice?.preference === 'pipeline', () => pipe.pickEngine('pipeline'), { disabled: () => p()?.choice?.pipelineDisabled }),
    'f-engine-pipeline-hint': () => text(() => p()?.choice?.hint),
    'pipeline-fields': () => shown(() => p()?.engine === 'pipeline'),
    'pf-unavailable': () => text(() => p()?.unavailable, true),
    'pf-task': () => input(() => p()?.task, (v) => pipe.setTask(v), { invalid: () => pinv('task') }),
    'pf-task-count': () => text(() => p()?.taskCount),
    'pf-task-opt': () => shown(() => p()?.taskOptional),
    'pf-demo': () => box(() => p()?.demo, (v) => pipe.setDemo(v)),
    'pf-scenario-row': () => shown(() => p()?.demo),
    'pf-scenario': () => input(() => p()?.scenario, (v) => pipe.setScenario(v)),
    'pf-scenario-hint': () => text(() => p()?.scenarioHint),
    'pf-setup': () => rowList('setup'),
    'pf-checks': () => rowList('checks'),
    'pf-setup-note': () => shown(() => p()?.setupNote),
    'pf-setup-add': () => button(() => p()?.setupAddDisabled, () => pipe.addRow('setup')),
    'pf-check-add': () => button(() => p()?.checkAddDisabled, () => pipe.addRow('check')),
    'pf-check-detect': () => button(() => p()?.detectDisabled, () => pipe.detectAgain()),
    'pf-checks-status': () => tone(() => p()?.checksStatus),
    'pf-setup-set': () => node({ get dataset() { return { demo: String(Boolean(p()?.demo)) }; } }),
    'pf-checks-set': () => node({ get dataset() { return { demo: String(Boolean(p()?.demo)) }; } }),
    'pf-models-set': () => node({ get dataset() { return { demo: String(Boolean(p()?.demo)) }; } }),
    'pf-policy-set': () => node({ get dataset() { return { demo: String(Boolean(p()?.demo)) }; } }),
    'pf-sandbox-set': () => node({ get dataset() { return {}; } }),
    'pf-native-row': () => shown(() => p()?.native),
    'pf-strict': () => box(() => p()?.strict, (v) => pipe.setStrict(v)),
    'pf-strict-hint': () => text(() => p()?.strictHint),
    'pf-strict-setup': () => text(() => p()?.strictSetup, true),
    'pf-scranton-state': () => tone(() => p()?.states.scranton),
    'pf-strict-state': () => tone(() => p()?.states.strict),
    'pf-docker-state': () => tone(() => p()?.states.docker),
    'pf-sandbox-status': () => tone(() => p()?.sandboxStatus),
    'pf-build': () => Object.defineProperties(button(() => p()?.build?.disabled, () => pipe.buildImage()), Object.getOwnPropertyDescriptors({
      get hidden() { return !p()?.build.shown; }, get textContent() { return p()?.build?.label ?? 'Build sandbox image'; },
    })),
    'pf-build-log': () => node({ get hidden() { return !p()?.buildTail; }, open: false }),
    'pf-build-tail': () => text(() => p()?.buildTail),
    'pf-image-row': () => shown(() => p()?.image.shown),
    'pf-image': () => input(() => p()?.image?.value, (v) => pipe.setImage(v), {
      disabled: () => !p()?.image.shown, invalid: () => pinv('image'),
      extra: {
        get placeholder() { return p()?.image?.placeholder ?? ''; },
        getAttribute(k) { if (k === 'aria-invalid') return pinv('image') ? 'true' : null; if (k === 'aria-describedby') return pinv('image') ? 'pf-sandbox-status' : null; return null; },
      },
    }),
    'pf-image-hint': () => text(() => p()?.image?.hint ?? 'optional'),
    'pf-trust-row': () => shown(() => p()?.trust),
    'pf-trust': () => box(() => p()?.trust?.checked, (v) => pipe.setTrust(v), { invalid: () => pinv('trust'), hidden: () => !p()?.trust }),
    'pf-trust-kept': () => shown(() => p()?.trust?.kept),
    'pf-trust-demo': () => shown(() => p()?.trustDemo),
    'pf-model-all': () => button(() => p()?.demo, () => pipe.useForAll()),
    'pf-models-note': () => text(() => p()?.modelsNote),
    'pf-exec-row': () => node({ get dataset() { return { disabled: String(Boolean(p()?.execDisabled)) }; } }),
    'pf-replans': () => pipeSelect('replans', () => p()?.execDisabled),
    'pf-parallel': () => pipeSelect('parallel', () => p()?.execDisabled),
    'pf-grounding': () => Object.defineProperties(pipeSelect('grounding', () => p()?.groundingHeld), Object.getOwnPropertyDescriptors({
      getAttribute: (k) => (k === 'aria-describedby' && p()?.groundingHeld ? 'pf-grounding-hint' : null),
    })),
    'pf-grounding-hint': () => shown(() => p()?.groundingHeld),
    'pf-guidance': () => box(() => p()?.guidance, (v) => pipe.setField('guidance', v), { disabled: () => false }),
    'pf-approval': () => pipeSelect('approval', () => p()?.demo),
    'pf-delivery': () => pipeSelect('delivery'),
  };
  const TEAM_FIELDS = {
    'f-request': 'request', 'f-workspace': 'workspace', 'f-cycles': 'cycles', 'f-stalled': 'stalled', 'f-budget': 'budget', 'f-scenario': 'scenario',
    'f-delay': 'delay', 'f-parallel': 'parallel', 'f-image': 'image', 'f-approve-timeout': 'approvalTimeout',
  };
  const SANDBOXES = ['scranton', 'docker', 'host'];

  function make(id) {
    if (els[id]) return els[id]();
    if (TEAM_FIELDS[id]) return teamField(id, TEAM_FIELDS[id]);
    let x = /^f-sandbox-(scranton|docker|host)$/.exec(id);
    if (x) return radio(() => f().sandbox === x[1], () => form.setSandbox(x[1]), { disabled: () => s().sandboxDisabled, invalid: () => x[1] === 'scranton' && inv('sandbox') });
    x = /^f-permissions-(ask|auto|bypass)$/.exec(id);
    if (x) return radio(() => f().permissions === x[1], () => form.set('permissions', x[1]), { disabled: () => s().permissionsDisabled, invalid: () => x[1] === 'ask' && inv('permissions') });
    x = /^f-gate-(.+)$/.exec(id);
    if (x) {
      const g = () => s().workflow.rows.find((r) => r.id === x[1]);
      return box(() => g()?.on, (v) => form.setGate(x[1], v), { disabled: () => g()?.disabled, invalid: () => g()?.invalid && !s().invalid.includes(`stage.${x[1]}`) });
    }
    x = /^f-stage-(.+)$/.exec(id);
    if (x) {
      const g = () => s().workflow.rows.find((r) => r.id === x[1]);
      return input(() => g()?.stage, (v) => form.setStage(x[1], v), {
        disabled: () => g()?.stageDisabled, invalid: () => s().invalid.includes(`stage.${x[1]}`),
        extra: { getAttribute(k) { if (k === 'aria-invalid') return s().invalid.includes(`stage.${x[1]}`) ? 'true' : null; if (k === 'aria-label') return g()?.stageLabel ?? null; return null; } },
      });
    }
    x = /^model-row-(.+)$/.exec(id);
    if (x) return picker?.has(x[1]) ? node({ get hidden() { return !m().shown || !m().rows.some((r) => r.role === x[1]); }, get dataset() { return { role: x[1] }; } }) : null;
    x = /^f-model-(.+)-note$/.exec(id);
    if (x) return text(() => m().rows.find((r) => r.role === x[1])?.note, true);
    x = /^f-model-(.+)$/.exec(id);
    if (x) {
      if (!picker?.has(x[1])) return null;
      const r = () => m().rows.find((y) => y.role === x[1]);
      return input(() => picker.value(x[1]), (v) => picker.pick(x[1], v), {
        disabled: () => Boolean(m().demo), invalid: () => r()?.invalid,
        extra: { get childNodes() { return optionNodes(r()?.options ?? [{ value: '', label: '' }]); }, dataset: { role: x[1] } },
      });
    }
    x = /^pf-(scranton|docker|host)$/.exec(id);
    if (x) return radio(() => p()?.sandbox === x[1], () => pipe.setSandbox(x[1]), { invalid: () => p()?.sandbox === x[1] && pinv('sandbox') });
    x = /^pf-model-(planner|implementer|reviewer)$/.exec(id);
    if (x) {
      return input(() => p()?.models[x[1]], (v) => pipe.setModel(x[1], v), {
        disabled: () => p()?.demo, invalid: () => pinv(`models.${x[1]}`),
        extra: { get childNodes() { return optionNodes(p()?.modelOptions); } },
      });
    }
    x = /^(pf-(?:setup|check)-\d+)-(id|cmd|network|required|kind|remove|error)$/.exec(id);
    if (x) return pipeRow(x[1]) ? rowNode(x[1], x[2]) : null;
    return undefined;
  }

  function $(id) {
    if (cache.has(id)) return cache.get(id);
    const n = make(id);
    if (n === undefined) return page$(id);
    if (n) cache.set(id, n);
    return n;
  }

  // focus as the island moves it: a field that cannot take it leaves the error line to be read
  const usable = (n) => n && !n.disabled && !n.hidden;
  let seen = { form: s().focus.seq, pipe: p()?.focus.seq ?? 0 };
  const follow = () => {
    const fs = s().focus;
    if (fs.seq !== seen.form) {
      seen.form = fs.seq;
      if (fs.to && s().open) {
        const n = $(fs.to);
        (usable(n) ? n : $('run-error')).focus();
      }
    }
    const ps = p()?.focus;
    if (ps && ps.seq !== seen.pipe) {
      seen.pipe = ps.seq;
      if (ps.to === 'pf-task-if-team') {
        const a = globalThis.document.activeElement;
        if (!a || [...cache.values()].includes(a)) $('pf-task').focus();
      } else if (ps.to) {
        const n = $(ps.to);
        if (n && (usable(n) || ps.to === 'pf-sandbox-status')) n.focus();
      }
    }
  };
  form.subscribe(follow);
  pipe?.subscribe(follow);
  return $;
}

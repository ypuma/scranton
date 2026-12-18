// The per-role model selects of the New run drawer, without the DOM: filled from GET /api/models, one row per role
// the run starts (the built-in ones and every custom gate of the catalog). The picks hold in every sandbox: the model
// calls are made on this computer. The run drawer island renders the snapshot.
import {
  MODEL_ROLES, MODELS_KEY, DOCKER_NOTE, AUTOMATIC_NOTE, parseModels, modelGroups, parseStoredModels, resolveChoices, missingNote, storeChoice,
  buildModels, credentialHint, defaultLabel, planNote, runRoles, parseModelKey,
} from './accounts.js';
import { store } from './control-panel.js';
import { latestRead } from './latest-read.js';
import { getJson } from './request.js';
import { ROLE_NAMES, ROLE_TITLES, ROLE_DESCRIPTIONS, ASSISTANT_ID } from './state.js';

// a built-in role: its name, what it does and its description, from the one table of state.js
const builtin = (role) => (Object.hasOwn(ROLE_NAMES, role) ? { label: ROLE_NAMES[role], hint: ROLE_TITLES[role], about: ROLE_DESCRIPTIONS[role] } : null);

// openAccounts(): the Accounts drawer; canOpenAccounts(): whether this page may open it
export function createModelPickerStore({ openAccounts, canOpenAccounts }) {
  const listeners = new Set();
  let support = 'unknown';
  let catalog = null;
  let accounts = null;
  let catalogKey = '';
  // every stored choice, also one for a custom agent the catalog does not list (yet)
  let stored = parseStoredModels(store.get(MODELS_KEY), null);
  let loadedOnce = false;
  let failed = false;
  let status = '';
  // gates: the stages the Workflow section picked (undefined: the engine default); agents: the server's catalog;
  // task: the drawer starts a task run, which has the Assistant alone
  let ctx = { demo: false, sandbox: 'scranton', noPlan: false, configured: null, gates: undefined, agents: null, names: null, task: false };
  // the roles in order (built-in, the Assistant, then the custom gates of the catalog), and what each select holds
  let roles = [...MODEL_ROLES, ASSISTANT_ID];
  let custom = {};
  let values = Object.fromEntries(roles.map((r) => [r, '']));
  let notes = {};
  let invalid = new Set();
  let open = false;
  let snap = null;

  function syncRoles() {
    const list = (ctx.agents ?? []).filter((a) => !a.builtin && a.gate);
    const next = [...MODEL_ROLES, ASSISTANT_ID, ...list.map((a) => a.id)];
    custom = Object.fromEntries(list.map((a) => [a.id, { label: a.name, hint: (a.title || 'custom gate').toLowerCase() }]));
    if (next.join() === roles.join()) return;
    const added = next.filter((r) => !roles.includes(r));
    roles = next;
    values = Object.fromEntries(roles.map((r) => [r, values[r] ?? '']));
    if (added.length) fill(true);
  }

  function fill(force = false) {
    const key = JSON.stringify(catalog);
    if (key === catalogKey && !force) return;
    catalogKey = key;
    const choices = resolveChoices(stored, catalog, roles);
    const offered = new Set(modelGroups(catalog).filter((g) => !g.disabled).flatMap((g) => g.options.map((o) => o.value)));
    for (const role of roles) {
      const want = choices[role].value;
      // a value that is not offered (any more) leaves the select on its default
      values[role] = want && offered.has(want) ? want : '';
      notes[role] = missingNote(choices[role].missing);
    }
  }

  function compute() {
    syncRoles();
    if (support !== 'yes') return { shown: false, status, signin: null, rows: [], open };
    const groups = modelGroups(catalog);
    const options = (role) => [{ value: '', label: defaultLabel(ctx.demo ? null : ctx.configured, role) }, ...groups.map((g) => ({
      type: 'section', title: g.label, disabled: g.disabled,
      options: g.options.map((o) => ({ value: o.value, label: o.text, description: o.title, disabled: g.disabled })),
    }))];
    // a select for each role the run starts; a demo shows them all, dimmed. A task run has the Assistant alone, and the
    // Assistant is never one of a Team run.
    const used = ctx.task ? [ASSISTANT_ID] : runRoles({ noPlan: ctx.noPlan, gates: ctx.gates });
    const demo = ctx.demo && !ctx.task;
    const hint = !ctx.demo && credentialHint({ accounts, catalog });
    const plan = ctx.demo ? '' : planNote(catalog, accounts);
    return {
      shown: true, status, demo, open, retry: failed && !models.loading(),
      rows: roles.filter((role) => (ctx.task ? role === ASSISTANT_ID : role !== ASSISTANT_ID && (demo || used.includes(role)))).map((role) => ({
        role, ...(builtin(role) ?? custom[role] ?? { label: role, hint: 'custom gate' }), id: role,
        options: options(role), value: values[role] ?? '',
        note: failed && stored[role] ? `Saved model ${stored[role].model} has not been verified.` : notes[role] ?? '',
        unverified: failed && Boolean(stored[role]), disabled: demo, invalid: invalid.has(role),
      })),
      note: ctx.demo ? 'A demo uses a scripted model; no real model is used.' : `Only models of signed-in accounts and configured API keys can be picked. ${AUTOMATIC_NOTE}`,
      docker: ctx.demo || ctx.sandbox !== 'docker' ? '' : DOCKER_NOTE,
      plan,
      signin: hint ? { canOpen: canOpenAccounts() } : null,
    };
  }

  function changed() {
    snap = compute();
    for (const fn of listeners) fn();
  }

  const models = latestRead(signal => getJson('/api/models', signal), (doc) => {
    const next = doc && parseModels(doc);
    failed = doc !== null && !next;
    if (doc === null) {
      support = 'no';
      catalog = null;
      status = '';
    } else if (next) {
      support = 'yes';
      loadedOnce = true;
      catalog = next;
      status = '';
    } else {
      status = Object.keys(stored).length ? 'Could not verify saved models. Retry or select the agent default.'
        : loadedOnce ? 'Could not refresh models. Showing the last available list.' : 'The model list could not be loaded; every role uses its default.';
      if (support === 'unknown') support = 'yes';
    }
    fill();
    changed();
  });

  async function load(fresh = false) {
    if (!loadedOnce) status = 'Loading the model list...';
    let pending = models.run(fresh);
    changed();
    // A follow-up waiting for the original load needs the replacement too.
    while (!await pending && models.loading()) pending = models.run();
  }

  snap = compute();
  return {
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    // the New run drawer opened, or a follow-up reads the list: -> a promise that settles once it is in
    open: () => load(),
    // whether the drawer is on screen: a sign-in then reloads the list
    shown(isOpen) {
      open = isOpen;
    },
    // the Accounts drawer changed who is signed in
    setAccounts(list) {
      accounts = list;
      if (open || models.loading()) load(true);
      else changed();
    },
    sync(next) {
      ctx = { ...ctx, ...next };
      changed();
    },
    pick(role, value) {
      values = { ...values, [role]: value };
      stored = storeChoice(stored, role, value);
      store.set(MODELS_KEY, JSON.stringify(stored));
      notes = { ...notes, [role]: '' };
      invalid.delete(role);
      changed();
    },
    // roles an error names (several selects at once); the run form marks the rest
    markInvalid(list) {
      invalid = new Set(list);
      changed();
    },
    clearInvalid() {
      if (!invalid.size) return;
      invalid = new Set();
      changed();
    },
    openAccounts: () => openAccounts({ returnTo: 'run-submit' }),
    // run = { demo, noPlan, gates } of the run to start (a follow-up is never a demo) -> { models } or { error, field }
    selection(run = ctx) {
      if (support === 'no' || (run.demo && !run.task)) return { models: {} };
      syncRoles();
      if (failed || models.loading() || !loadedOnce) {
        const used = run.task ? [ASSISTANT_ID] : runRoles({ noPlan: run.noPlan, gates: run.gates });
        const role = used.find(id => Object.hasOwn(stored, id));
        if (role) return {
          field: 'models.' + role,
          error: failed ? 'The saved model could not be verified. Retry the model list or choose the agent default.'
            : 'Checking saved models. Wait for the list before starting this run.',
        };
      }
      if (support !== 'yes') return { models: {} };
      // a task run: the Assistant's pick alone, checked like any other
      if (run.task) {
        const v = values[ASSISTANT_ID] ?? '';
        if (!v) return { models: {} };
        const c = parseModelKey(v);
        const offered = modelGroups(catalog).some((g) => !g.disabled && g.options.some((o) => o.value === v));
        return c && offered ? { models: { [ASSISTANT_ID]: c } }
          : { error: 'The model picked for the Assistant is not available any more. Pick another one or the default.', field: `models.${ASSISTANT_ID}` };
      }
      return buildModels({ ...values }, catalog, { names: ctx.names, ...run });
    },
    // the model list as last read, null before: the empty states decide their sign-in note from it too
    catalog: () => (support === 'yes' ? catalog : null),
    // whether a role has a select (an error that names a custom gate's select)
    has: (role) => roles.includes(role),
    value: (role) => values[role] ?? '',
  };
}

// The Agents drawer without the DOM (.enma/custom-agents-contract.md sections 2, 6 and 10): one row per agent
// (built-in and custom) with its keywords, tools, model and prompt source, and three forms that open in place one at
// a time: the prompt editor, an agent's settings and New agent. One unsaved guard covers every form, and a reply
// for a form that closed meanwhile is dropped. Prompt text is held only while the drawer is open; it is never stored
// or logged here. The island in visualizer/src/agents/ renders it and carries out focus requests.
import {
  AGENTS_URL, PROMPT_MAX_BYTES, INSTRUCTION_MAX, CUSTOM_MAX, parseAgents, promptUrl, agentUrl, utf8Bytes, missingKeywords, missingNote,
  roleView, buildPrompt, isDirty, resetConfirm, discardConfirm, discardSettingsConfirm, deleteConfirm, promptError, probeDelay,
  defaultKeywords, idProblem, buildNewAgent, buildAgentPatch, modelValueKey, instructionText, canResetInstruction, agentErrorField, agentError,
  customCount, formTools, THINKING_LEVELS,
} from './agents.js';
import { parseModels, modelGroups, AUTOMATIC } from './accounts.js';
import { sendJson } from './control-panel.js';
import { getJson } from './accounts-store.js';
import { stripBidi } from './format.js';

export const ID_HINT = '2-20 characters, a letter first. Fixed once created.';
export const TOOL_NAMES = ['read', 'grep', 'find', 'ls', 'bash'];
const lines = (t) => String(t ?? '').replace(/\r\n?/g, '\n');
const capital = (t) => `${t.charAt(0).toUpperCase()}${t.slice(1)}`;
// the server's own words for a refused request; the run-state wording of sendJson does not fit here
const serverMessage = (res) => (typeof res.data?.error === 'string' ? res.data.error : res.status ? '' : res.error);
const QUIET = Object.freeze({ text: '', tone: '' });
const SETTINGS_FIELDS = ['model', 'thinking', 'instruction', 'name', 'title', 'passKeyword', 'failKeyword', 'tools'];
const CREATE_FIELDS = ['id', 'name', 'title', 'passKeyword', 'failKeyword', 'instruction', 'tools', 'model', 'thinking'];

// pinned: { source } of a field set by scranton.config.json or the environment
function pinnedNote(r, what, field) {
  if (!field.pinned) return '';
  return field.source === 'env'
    ? `Set by env (SCRANTON_${r.id.toUpperCase()}_${what.toUpperCase()}), so it is read only here.`
    : `Set by config (agents.${r.id}.${what} in scranton.config.json), so it is read only here.`;
}

// confirm: the shared confirm dialog; onChange: an agent was created, changed or deleted (the New run drawer lists the gates)
export function createAgentsStore({ getControl, confirm, onChange = () => {}, timers = globalThis }) {
  const listeners = new Set();
  // 'unknown' until the first answer, 'no' when the server has no /api/agents
  let support = 'unknown';
  let wasOn = false;
  let isOpen = false;
  // the roles document while the drawer is open, null otherwise
  let doc = null;
  let loading = null;
  // GET /api/models while the drawer is open: the options of the model selects (null: Automatic only)
  let catalog = null;
  // what is open: the prompt editor of a role, the settings of a role, or New agent; at most one of them
  let editing = null;
  let settingsFor = null;
  let creating = false;
  let prompt = { text: '', error: '', note: QUIET, invalid: false };
  let settings = null;
  let create = null;
  // the forms as they were opened, to tell an edit from nothing
  let settingsSnap = '';
  let createSnap = '';
  let busy = false;
  // bumped whenever a form opens, closes or the drawer closes: a reply for an older one is dropped
  let gen = 0;
  let probeTimer = 0;
  let probeAttempt = 0;
  let error = '';
  let status = '';
  let focus = { to: null, seq: 0 };
  let snap = null;

  const on = () => Boolean(getControl()?.gates.on);
  const role = (id) => doc?.roles.find((r) => r.id === id) ?? null;
  const want = (to) => { focus = { to, seq: focus.seq + 1 }; };
  // a focus target for the shared confirm dialog, which focuses what an action hands back
  const target = (to) => (to ? { hidden: false, focus: () => { want(to); changed(); } } : null);
  const promptDirty = () => Boolean(editing) && isDirty(role(editing), prompt.text);
  const settingsDirty = () => Boolean(settingsFor) && JSON.stringify(settings.fields) !== settingsSnap;
  const createDirty = () => creating && JSON.stringify(create.fields) !== createSnap;
  const dirty = () => promptDirty() || settingsDirty() || createDirty();
  // the roles document's own list, else the one GET /api/control reports, else the engine's of today
  const levels = () => doc?.thinkingLevels ?? getControl()?.control?.thinkingLevels ?? THINKING_LEVELS;

  // the options of a model select: Automatic, one section per provider, and the model the server reports when the
  // list does not have it (any more)
  function modelOptions(value, current) {
    const groups = modelGroups(catalog);
    const options = [{ value: '', label: AUTOMATIC }, ...groups.map((g) => ({
      type: 'section', title: g.label, disabled: g.disabled,
      options: g.options.map((o) => ({ value: o.value, label: o.text, description: o.title, disabled: g.disabled })),
    }))];
    if (value && !groups.some((g) => g.options.some((o) => o.value === value)) && current) {
      options.push({ value, label: `${stripBidi(current.provider)}/${stripBidi(current.model)} (not in the model list)` });
    }
    return options;
  }

  function thinkingOptions(value) {
    const list = levels().includes(value) || !value ? levels() : [...levels(), value];
    return [{ value: '', label: AUTOMATIC }, ...list.map((l) => ({ value: l, label: l }))];
  }

  // ------------------------------------------------------------ what the views show
  function rowView(r) {
    const v = roleView(r);
    return {
      id: r.id, name: r.name, title: r.title, description: r.description ?? '', source: { text: v.source, tone: v.sourceTone }, kind: v.kind,
      keywords: r.keywords, tools: v.tools, model: v.model, builtin: r.builtin, promptSource: r.prompt.source,
      edit: { label: v.action, aria: `${v.action} of ${r.inText}`, open: editing === r.id, disabled: busy },
      settings: { aria: `Settings of ${r.inText}`, open: settingsFor === r.id, disabled: busy },
    };
  }

  function editorView() {
    const r = role(editing);
    if (!r) return null;
    const v = roleView(r);
    const editable = r.prompt.editable;
    const bytes = utf8Bytes(prompt.text);
    // the server's list for the saved text, the editor's own check for a draft
    const missing = promptDirty() ? missingKeywords(prompt.text, r.keywords) : r.prompt.missingKeywords;
    return {
      for: r.id, title: `${capital(r.inText)}'s system prompt`, text: prompt.text, readOnly: !editable,
      count: { text: editable ? `${bytes} / ${PROMPT_MAX_BYTES} bytes` : `${bytes} bytes`, tone: bytes > PROMPT_MAX_BYTES ? 'error' : '' },
      note: v.note, warning: missingNote(missing), error: prompt.error, status: prompt.note, invalid: prompt.invalid,
      save: editable ? { disabled: busy || !promptDirty() } : null,
      reset: editable && r.prompt.source === 'custom' ? { label: r.builtin ? 'Reset to built-in' : 'Reset to starter', disabled: busy } : null,
      cancel: { label: editable ? 'Cancel' : 'Close', disabled: busy }, disabled: busy,
    };
  }

  function settingsView() {
    const r = role(settingsFor);
    if (!r) return null;
    const n = lines(settings.fields.instruction).length;
    return {
      for: r.id, title: `${capital(r.inText)}'s settings`, identity: !r.builtin, gate: r.gate, fields: settings.fields,
      modelOptions: modelOptions(settings.fields.model, r.model.value), thinkingOptions: thinkingOptions(settings.fields.thinking),
      modelPinned: r.model.pinned, thinkingPinned: r.thinking.pinned,
      modelNote: pinnedNote(r, 'model', r.model), thinkingNote: pinnedNote(r, 'thinking', r.thinking),
      count: { text: `${n} / ${INSTRUCTION_MAX}`, tone: n > INSTRUCTION_MAX ? 'error' : '' },
      resetInstruction: r.gate && canResetInstruction(r, settings.fields.instruction),
      error: settings.error, invalid: settings.invalid, status: settings.note,
      delete: r.builtin ? null : { disabled: busy }, save: { disabled: busy || !settingsDirty() }, disabled: busy,
    };
  }

  function createView() {
    if (!creating) return null;
    const d = defaultKeywords(create.fields.id);
    const typed = create.fields.id.trim();
    const problem = typed ? idProblem(typed, doc?.roles ?? []) : '';
    const n = lines(create.fields.instruction).length;
    return {
      fields: create.fields, placeholders: { pass: d.pass, fail: d.fail },
      // the id is checked as it is typed, once there is something to check
      idHint: { text: problem || ID_HINT, tone: problem ? 'error' : '' }, idInvalid: Boolean(problem) || create.invalid === 'id',
      modelOptions: modelOptions(create.fields.model, null), thinkingOptions: thinkingOptions(create.fields.thinking),
      count: { text: `${n} / ${INSTRUCTION_MAX}`, tone: n > INSTRUCTION_MAX ? 'error' : '' },
      error: create.error, invalid: create.invalid, status: create.note, disabled: busy,
    };
  }

  function compute() {
    const full = customCount(doc?.roles) >= CUSTOM_MAX;
    return {
      button: { shown: on() && support === 'yes' },
      open: isOpen,
      error, status,
      empty: doc ? '' : support === 'no' ? 'This server does not offer agent settings.' : loading ? 'Loading agents...' : '',
      warnings: doc?.warnings ?? [],
      rows: doc ? doc.roles.map(rowView) : null,
      editor: editorView(),
      settings: settingsView(),
      create: createView(),
      createRow: doc ? { disabled: busy || full, open: creating, limit: full ? `${CUSTOM_MAX} custom agents is the most there can be. Delete one to add another.` : '' } : null,
      foot: dirty() ? 'Unsaved changes' : '',
      busy,
      focus,
    };
  }

  function changed() {
    // a role deleted elsewhere takes its open form with it
    if (doc && editing && !role(editing)) closeEditor({ force: true, focusBack: false });
    if (doc && settingsFor && !role(settingsFor)) closeSettings({ force: true, focusBack: false });
    snap = compute();
    for (const fn of listeners) fn();
  }

  // ------------------------------------------------------------ server
  // Only an open drawer holds the document; the probe for the button drops the prompt texts at once.
  function load() {
    if (loading) return loading;
    loading = getJson(AGENTS_URL).then((answer) => {
      loading = null;
      if (answer === null) {
        support = 'no';
        doc = null;
        probeAttempt = 0;
      } else if (answer !== undefined && parseAgents(answer)) {
        support = 'yes';
        probeAttempt = 0;
        doc = isOpen ? parseAgents(answer) : null;
        if (isOpen) error = '';
      } else if (isOpen) {
        error = 'The agents could not be loaded. Close and open the drawer to try again.';
      }
      // no definitive answer yet (network error, 5xx): ask again, like the Accounts panel, until there is one
      if (support === 'unknown' && on()) {
        timers.clearTimeout(probeTimer);
        probeTimer = timers.setTimeout(() => {
          if (support === 'unknown' && on()) load();
        }, probeDelay(probeAttempt++));
      }
      render();
    });
    changed();
    return loading;
  }

  // The model list of the New run drawer, for the model selects here; without it only Automatic is offered.
  function loadModels() {
    return getJson('/api/models').then((answer) => {
      const next = answer ? parseModels(answer) : null;
      if (!isOpen || !next) return;
      catalog = next;
      changed();
    });
  }

  function render() {
    if (!on()) {
      // nothing can be saved without control: the drawer closes, unsaved text included
      if (isOpen) closeDrawer();
      if (wasOn) support = 'unknown';
      wasOn = false;
      timers.clearTimeout(probeTimer);
      probeAttempt = 0;
      return changed();
    }
    if (!wasOn) {
      wasOn = true;
      load();
    }
    changed();
  }

  // ------------------------------------------------------------ one form at a time
  // Runs next() at once, or after the human agreed to drop unsaved edits.
  function guard(next) {
    if (!dirty()) return next();
    const ask = promptDirty() ? discardConfirm(role(editing)) : discardSettingsConfirm(settingsFor ? role(settingsFor) : null);
    confirm({
      ...ask,
      action: () => {
        prompt = { ...prompt, text: '' };
        return { focus: target(next() ?? null) };
      },
    });
    return undefined;
  }

  // the form that is open goes without a question (the human was asked already, or nothing is lost)
  function closeOthers(keep) {
    if (keep !== 'prompt') closeEditor({ force: true, focusBack: false });
    if (keep !== 'settings') closeSettings({ force: true, focusBack: false });
    if (keep !== 'create') closeCreate({ force: true, focusBack: false });
  }

  // ------------------------------------------------------------ prompt editor
  function openEditor(id) {
    const r = role(id);
    if (!r) return null;
    closeOthers('prompt');
    gen += 1;
    editing = id;
    prompt = { text: r.prompt.text, error: '', note: QUIET, invalid: false };
    want('prompt-text');
    changed();
    return 'prompt-text';
  }

  // force: no question about unsaved edits (they were saved, reset or cannot be kept); -> the focus target it leaves
  function closeEditor({ force = false, focusBack = true } = {}) {
    if (!editing) return null;
    if (!force && dirty()) {
      guard(() => closeEditor({ force: true, focusBack }));
      return null;
    }
    const id = editing;
    gen += 1;
    editing = null;
    prompt = { text: '', error: '', note: QUIET, invalid: false };
    const back = `row:${id}:edit`;
    if (focusBack) want(back);
    if (snap) changed();
    return back;
  }

  async function savePrompt() {
    const r = role(editing);
    if (busy || !r || !promptDirty()) return;
    const built = buildPrompt(prompt.text, r);
    if (built.error) {
      prompt = { ...prompt, error: built.error, invalid: true };
      want('prompt-text');
      return changed();
    }
    busy = true;
    const at = gen;
    prompt = { ...prompt, note: { text: 'Saving...', tone: 'busy' } };
    changed();
    const res = await sendJson('PUT', promptUrl(r.id), built.body);
    // closed (and maybe reopened on another prompt) meanwhile: this reply belongs to an editor that is gone; a
    // reopened drawer only gets its rows refreshed, its editor is left alone
    if (at !== gen || !isOpen) {
      if (res.ok && isOpen) load();
      return;
    }
    busy = false;
    prompt = { ...prompt, note: QUIET };
    if (!res.ok) {
      prompt = { ...prompt, error: promptError(res.status, res.error, r), invalid: true };
      want('prompt-text');
      return changed();
    }
    await load();
    if (at !== gen || !isOpen) return;
    const back = closeEditor({ force: true, focusBack: false });
    status = `Saved ${r.inText}'s prompt. Runs started from now on use it.`;
    want(back ?? 'status');
    changed();
  }

  function resetPrompt() {
    const r = role(editing);
    if (busy || !r) return;
    confirm({
      ...resetConfirm(r),
      action: async () => {
        busy = true;
        const at = gen;
        changed();
        const res = await sendJson('DELETE', promptUrl(r.id));
        if (at !== gen || !isOpen) {
          if (res.ok && isOpen) load();
          return {};
        }
        busy = false;
        if (!res.ok) {
          changed();
          return { error: promptError(res.status, res.error, r) };
        }
        await load();
        if (at !== gen || !isOpen) return {};
        const back = closeEditor({ force: true, focusBack: false });
        status = `${capital(r.inText)}'s prompt is the ${r.builtin ? 'built-in' : 'starter'} one again.`;
        changed();
        return { focus: target(back ?? 'status') };
      },
    });
  }

  // ------------------------------------------------------------ settings
  function openSettings(id) {
    const r = role(id);
    if (!r) return null;
    closeOthers('settings');
    gen += 1;
    settingsFor = id;
    const d = defaultKeywords(r.id);
    const boxes = r.builtin ? [] : formTools(r);
    settings = {
      fields: {
        model: modelValueKey(r), thinking: r.thinking.value ?? '', instruction: r.gate ? instructionText(r) : '',
        name: r.builtin ? '' : r.name, title: r.builtin ? '' : r.title,
        passKeyword: r.builtin ? '' : r.passKeyword ?? d.pass, failKeyword: r.builtin ? '' : r.failKeyword ?? d.fail,
        tools: TOOL_NAMES.filter((t) => boxes.includes(t)),
      },
      error: '', invalid: null, note: QUIET,
    };
    settingsSnap = JSON.stringify(settings.fields);
    const first = !r.builtin ? 'settings-name' : !r.model.pinned ? 'settings-model' : r.gate ? 'settings-instruction' : 'settings-cancel';
    want(first);
    changed();
    return first;
  }

  function closeSettings({ force = false, focusBack = true } = {}) {
    if (!settingsFor) return null;
    if (!force && dirty()) {
      guard(() => closeSettings({ force: true, focusBack }));
      return null;
    }
    const id = settingsFor;
    gen += 1;
    settingsFor = null;
    settings = null;
    const back = `row:${id}:settings`;
    if (focusBack) want(back);
    if (snap) changed();
    return back;
  }

  function setSettings(name, value) {
    if (!settings) return;
    settings = { ...settings, fields: { ...settings.fields, [name]: name === 'instruction' ? lines(value) : value }, error: '', invalid: settings.invalid === name ? null : settings.invalid };
    changed();
  }

  async function saveSettings() {
    const r = role(settingsFor);
    if (busy || !r) return;
    const built = buildAgentPatch(settings.fields, r, doc.roles, levels());
    if (built.error) return fail('settings', built);
    if (!Object.keys(built.body).length) return closeSettings({ force: true });
    busy = true;
    const at = gen;
    settings = { ...settings, note: { text: 'Saving...', tone: 'busy' } };
    changed();
    const res = await sendJson('PATCH', agentUrl(r.id), built.body);
    if (res.ok) onChange();
    if (at !== gen || !isOpen) {
      if (res.ok && isOpen) load();
      return;
    }
    busy = false;
    settings = { ...settings, note: QUIET };
    if (!res.ok) {
      const msg = serverMessage(res);
      return fail('settings', { error: agentError(res.status, msg, r), field: agentErrorField(msg, SETTINGS_FIELDS) });
    }
    await load();
    if (at !== gen || !isOpen) return;
    const back = closeSettings({ force: true, focusBack: false });
    status = `Saved ${r.inText}'s settings. Runs started from now on use them.`;
    want(back ?? 'status');
    changed();
  }

  // a check that failed: the message in the form, the field it is about marked and focused
  function fail(form, { error: message, field }) {
    const fields = form === 'settings' ? SETTINGS_FIELDS : CREATE_FIELDS;
    const f = fields.includes(field) ? field : null;
    if (form === 'settings') settings = { ...settings, error: message, invalid: f };
    else create = { ...create, error: message, invalid: f };
    if (f) want(`${form}-${f}`);
    changed();
  }

  function deleteAgent() {
    const r = role(settingsFor);
    if (busy || !r || r.builtin) return;
    confirm({
      ...deleteConfirm(r),
      action: async () => {
        busy = true;
        const at = gen;
        changed();
        const res = await sendJson('DELETE', agentUrl(r.id));
        if (res.ok) onChange();
        if (at !== gen || !isOpen) {
          if (res.ok && isOpen) load();
          return {};
        }
        busy = false;
        if (!res.ok) {
          changed();
          return { error: agentError(res.status, serverMessage(res), r) };
        }
        // closed first: the reload would close the form of the agent that is gone and look like a newer request
        closeSettings({ force: true, focusBack: false });
        const after = gen;
        await load();
        if (after !== gen || !isOpen) return {};
        status = `Deleted ${r.name}. Runs started from now on cannot use it.`;
        changed();
        return { focus: target(snap.createRow && !snap.createRow.disabled ? 'create-open' : 'status') };
      },
    });
  }

  // ------------------------------------------------------------ new agent
  function openCreate() {
    if (!doc || customCount(doc.roles) >= CUSTOM_MAX) return null;
    closeOthers('create');
    gen += 1;
    creating = true;
    create = {
      fields: { id: '', name: '', title: '', passKeyword: '', failKeyword: '', instruction: '', tools: [...TOOL_NAMES], model: '', thinking: '' },
      error: '', invalid: null, note: QUIET,
    };
    createSnap = JSON.stringify(create.fields);
    want('create-id');
    changed();
    return 'create-id';
  }

  function closeCreate({ force = false, focusBack = true } = {}) {
    if (!creating) return null;
    if (!force && dirty()) {
      guard(() => closeCreate({ force: true, focusBack }));
      return null;
    }
    gen += 1;
    creating = false;
    create = null;
    if (focusBack) want('create-open');
    if (snap) changed();
    return 'create-open';
  }

  function setCreate(name, value) {
    if (!create) return;
    create = { ...create, fields: { ...create.fields, [name]: name === 'instruction' ? lines(value) : value }, error: '', invalid: create.invalid === name ? null : create.invalid };
    changed();
  }

  async function submitCreate() {
    if (busy || !creating || !doc) return;
    const built = buildNewAgent(create.fields, doc.roles, levels());
    if (built.error) return fail('create', built);
    busy = true;
    const at = gen;
    create = { ...create, note: { text: 'Creating...', tone: 'busy' } };
    changed();
    const res = await sendJson('POST', AGENTS_URL, built.body);
    if (res.ok) onChange();
    if (at !== gen || !isOpen) {
      if (res.ok && isOpen) load();
      return;
    }
    busy = false;
    create = { ...create, note: QUIET };
    if (!res.ok) {
      const msg = serverMessage(res);
      // a duplicate id is the only 409 about a field; too many agents is about none
      const field = res.status === 409 && /exist|duplicate|taken|already/i.test(msg) ? 'id' : agentErrorField(msg, CREATE_FIELDS);
      return fail('create', { error: agentError(res.status, msg), field });
    }
    await load();
    if (at !== gen || !isOpen) return;
    closeCreate({ force: true, focusBack: false });
    status = `Created ${built.body.name}. Turn it on for a run under New run, Workflow.`;
    want(`row:${built.body.id}:settings-or-status`);
    changed();
  }

  // ------------------------------------------------------------ drawer
  function open() {
    if (support !== 'yes' || !on()) return false;
    isOpen = true;
    error = '';
    status = '';
    doc = null;
    catalog = null;
    want('close');
    const loaded = load();
    loadModels();
    loaded.then(() => {
      // the first row's button once the list is there, unless the human already moved on
      if (isOpen && doc?.roles.length && !editing && !settingsFor && !creating) {
        want(`row:${doc.roles[0].id}:edit`);
        changed();
      }
    });
    return true;
  }

  function closeDrawer() {
    // nothing of the prompts or forms outlives the drawer, and no reply still on its way may act on the next one
    gen += 1;
    isOpen = false;
    editing = null;
    settingsFor = null;
    creating = false;
    prompt = { text: '', error: '', note: QUIET, invalid: false };
    settings = null;
    create = null;
    doc = null;
    catalog = null;
    busy = false;
    changed();
  }

  // the Close button, Escape or the scrim: the same question when edits are unsaved
  function requestClose() {
    guard(() => {
      closeDrawer();
      return null;
    });
  }

  snap = compute();
  return {
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    render, open, requestClose,
    available: () => support === 'yes' && on(),
    editing: () => editing,
    settings: () => settingsFor,
    creating: () => creating,
    toggleEditor(id) {
      if (busy) return;
      if (editing === id) return closeEditor();
      guard(() => openEditor(id));
    },
    closeEditor: () => closeEditor(),
    setPrompt(text) {
      prompt = { ...prompt, text, error: '', invalid: false };
      changed();
    },
    savePrompt, resetPrompt,
    toggleSettings(id) {
      if (busy) return;
      if (settingsFor === id) return closeSettings();
      guard(() => openSettings(id));
    },
    closeSettings: () => closeSettings(),
    setSettings, saveSettings, deleteAgent,
    resetInstruction() {
      const r = role(settingsFor);
      if (busy || !r?.defaultInstruction) return;
      setSettings('instruction', r.defaultInstruction);
      want('settings-instruction');
      changed();
    },
    toggleCreate() {
      if (busy) return;
      if (creating) return closeCreate();
      guard(() => openCreate());
    },
    closeCreate: () => closeCreate(),
    setCreate, submitCreate,
  };
}

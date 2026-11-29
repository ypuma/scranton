// The Context surface of a chat without the DOM (.enma/context-contract.md section 10, .enma/context-budget-contract.md
// section 11): the one line in the follow-up composer that says what the next turn would receive, and the drawer with
// the chat document, its budget in tokens, the developer brief, Start fresh / Restore earlier turns and the project's
// budget, sharing switch and notes. It reads on scope change, when a run of the chat finished, after each change and
// when the drawer opens; it never polls. Every answer is checked against the chat it was asked for, so a reply that
// lands after the page moved on is dropped. Everything the views get is plain text.
import { CLIENT_HEADERS, CONTROL_HEADERS } from './control.js';
import { formatWhen } from './format.js';
import { findChat, findProject, sameScope, ALIVE_STATUSES } from './scope.js';
import {
  ENGINE_LABEL, UNREADABLE, DEFAULTS, BUDGET_MODES, METER_CELLS, contextUrl, chatContextUrl, parseProjectContext, parseChatContext, contextLine,
  summaryRows, usageText, meterFill, windowNote, cappedText, developerText, modelText, ruleText, flagsText, resetText, resetQuestion,
  sectionNote, budgetState, previewText, switchMode, rangeText, buildBudget, buildBudgetReset, atDefault, buildCrossChat, buildNotes,
  notesCount, unsupported, contextError, tokenText, instructionsText, instructionsPaths,
} from './context.js';

const BUSY_TEXT = { reset: 'Starting fresh...', restore: 'Restoring earlier turns...', settings: 'Saving...', notes: 'Saving notes...', budget: 'Saving budget...' };
const DONE_TEXT = {
  reset: 'Started fresh. The next turn gets none of the earlier turns of this chat.',
  restore: 'Earlier turns restored. The next turn gets them again.',
  notes: 'Notes saved. New turns of every chat in this project get them.',
  budget: 'Budget saved. The next turn of every chat in this project uses it.',
  budgetReset: 'Budget reset to the default.',
};
// the changes that answer with the project document; budget posts to the settings route
const PROJECT_KINDS = new Set(['settings', 'notes', 'budget']);
const NOT_LOADED = 'Context: not loaded';
const LINE_TITLE = 'What the next turn of this chat receives as context';
const QUIET = Object.freeze({ text: '', tone: '' });
const STATUS_OF = { settings: 'cross', notes: 'notes', budget: 'budget' };

// GET without a body, POST as JSON with the control headers. -> { ok, status, data }; status 0 = no answer
export async function request(url, { body, signal } = {}) {
  try {
    const r = await fetch(url, body === undefined
      ? { cache: 'no-store', headers: CLIENT_HEADERS, signal }
      : { method: 'POST', cache: 'no-store', headers: CONTROL_HEADERS, body: JSON.stringify(body), signal });
    let data = null;
    try { data = await r.json(); } catch { /* empty or non-JSON body */ }
    return { ok: r.ok, status: r.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  }
}

const crossHint = (on) => `${on
  ? 'On: the next turn of every chat here also gets a short digest of the other chats of this project.'
  : 'Off: no chat of this project receives or provides the other chats part.'} Projects never share anything with each other.`;
const crossText = (on) => (on
  ? 'Sharing is on. The chats of this project see a short digest of each other\'s turns.'
  : 'Sharing is off. No chat of this project receives or provides the other chats part.');

const blockView = (s) => ({ id: s.id, title: s.title, exact: Boolean(s.exact), kind: s.exact ? 'Exact' : 'Summary', size: tokenText(s.tokens), note: sectionNote(s), text: s.text });

// getProjects(): the sidebar's projects document (mode, names, chat status). confirm: the shared confirm dialog,
// used before unsaved notes or an unsaved budget are dropped. plannerModel(): the planner pick the Pipeline form
// will send ({ provider, model } or null), the recipient of a Pipeline chat's pack.
export function createContextStore({ getProjects = () => null, confirm = null, plannerModel = () => null } = {}) {
  const listeners = new Set();
  let isOpen = false;
  // { project, chat } on screen; null without a chat
  let scope = null;
  // bumped on every scope change: an answer for an older scope is dropped
  let gen = 0;
  // the parsed chat and project documents of the scope
  let doc = null;
  let pdoc = null;
  // null = not known yet, false = this server has no context routes (single hive, older server)
  let available = null;
  let chatError = '';
  let projectError = '';
  let loading = false;
  let readChat = null;
  // the planner pick the last chat read was asked for, as JSON
  let readPick = 'null';
  let readProject = null;
  let sending = null;
  // the change on its way: 'reset' | 'restore' | 'settings' | 'notes' | 'budget'
  let busy = null;
  let confirming = false;
  // the notes editor and the saved notes it started from; null while there is none
  let notes = '';
  let notesSnap = null;
  let notesInvalid = false;
  // the budget control, and as it was last filled from the documents; null while it was not
  let budget = { mode: 'auto', value: '', only: false };
  let budgetSnap = null;
  let budgetInvalid = false;
  // the switch while its change is on its way
  let crossPending = null;
  let status = { cross: QUIET, notes: QUIET, budget: QUIET, action: QUIET };
  let notesError = '';
  let budgetError = '';
  // the chat as the sidebar last reported it: { alive, runs }
  let last = null;
  let focus = { to: null, seq: 0 };
  let snap = null;

  const registry = () => getProjects()?.mode === 'registry';
  const dirty = () => notesSnap !== null && notes !== notesSnap;
  const budgetForm = () => JSON.stringify([budget.mode, budget.value, budget.only]);
  const budgetDirty = () => budgetSnap !== null && budgetForm() !== budgetSnap;
  const unsaved = () => dirty() || budgetDirty();
  // only a Pipeline chat sends the pick: a Team chat's recipients are the Agents defaults
  const pick = () => (findChat(getProjects(), scope)?.engine === 'pipeline' ? plannerModel() : null);
  const want = (to) => { focus = { to, seq: focus.seq + 1 }; };

  function lineView() {
    const show = Boolean(scope) && registry() && available === true && Boolean(doc || chatError);
    if (!show) return null;
    const stale = Boolean(doc && chatError);
    return {
      text: doc ? contextLine(doc, stale) : NOT_LOADED, tone: doc && !stale ? '' : 'error',
      title: stale ? `The last read failed, this is the context read before: ${chatError}` : LINE_TITLE,
    };
  }

  function budgetView(d) {
    const s = budgetState(d, pdoc);
    const defaults = pdoc?.defaults ?? DEFAULTS;
    const mode = BUDGET_MODES.includes(budget.mode) ? budget.mode : s.mode;
    const [lo, hi] = defaults[mode];
    const v = Number(budget.value);
    const off = Boolean(busy) || !pdoc;
    return {
      ...budget, min: lo, max: hi, range: rangeText(mode, defaults),
      // Automatic has no id an override could be stored under
      onlyLabel: s.id ? `Only for ${modelText(s.id)}` : '',
      preview: Number.isInteger(v) && v >= lo && v <= hi ? previewText({ mode, value: v }, d, defaults) : '',
      disabled: off, saveDisabled: off || !budgetDirty(), resetDisabled: off || atDefault(s, pdoc),
      resetTitle: s.override ? `Remove the override for ${modelText(s.id)}; the project rule applies again` : `Back to the default: ${ruleText(defaults.budget)}`,
      error: budgetError, invalid: budgetInvalid, status: status.budget,
    };
  }

  function contentView(d) {
    const navDoc = getProjects();
    const text = usageText(d);
    const { used, tokens: budgetTokens } = d.budget;
    const flags = flagsText(d);
    // the project document carries the AGENTS.md summary; a chat document that has it stands in until that is read
    const i = pdoc?.instructions !== undefined ? pdoc.instructions : d.instructions;
    const shared = crossPending ?? (pdoc ?? d).settings.crossChat;
    const dev = d.developer?.text ? [{ id: 'developer', title: 'Developer brief', tokens: d.developer.tokens, text: d.developer.text, exact: true }] : [];
    return {
      engine: ENGINE_LABEL[d.engine], truncated: Boolean(d.truncated), degraded: Boolean(d.degraded),
      resetAt: d.reset ? `Fresh start ${formatWhen(d.reset.at)}` : '',
      usage: text,
      meter: budgetTokens ? { cells: METER_CELLS, full: meterFill(used, budgetTokens), max: budgetTokens, now: Math.min(used, budgetTokens), text } : null,
      windowNote: windowNote(d.model), capped: cappedText(d),
      figures: summaryRows(d),
      // shortening to fit is routine; only a part that could not be read is loud
      flags: flags ? { text: flags, tone: d.degraded ? '' : 'quiet' } : null,
      sections: d.sections.map(blockView), sectionsEmpty: d.sections.length ? '' : 'Nothing yet. The next turn starts with its request alone.',
      developer: d.developer ? { usage: developerText(d.developer), blocks: dev.map(blockView), empty: dev.length === 0 } : null,
      history: resetText(d, (t) => formatWhen(t)),
      reset: { disabled: Boolean(busy), expanded: confirming },
      restore: d.reset ? { disabled: Boolean(busy) } : null,
      confirm: confirming ? { question: resetQuestion(d), disabled: Boolean(busy) } : null,
      action: status.action,
      projectName: findProject(navDoc, scope?.project)?.name ?? '',
      projectError,
      instructions: instructionsText(i), instructionsPaths: instructionsPaths(i),
      cross: { checked: shared, hint: crossHint(shared), disabled: Boolean(busy) || !pdoc, status: status.cross },
      notes: {
        value: notes, disabled: !pdoc || busy === 'notes', count: notesCount(notes), saveDisabled: Boolean(busy) || !pdoc || !dirty(),
        undo: dirty(), error: notesError, invalid: notesInvalid, status: status.notes,
      },
      budget: budgetView(d),
    };
  }

  function compute() {
    const navDoc = getProjects();
    return {
      line: lineView(),
      open: isOpen,
      chat: findChat(navDoc, scope)?.title ?? '',
      empty: !scope ? 'No chat is selected.' : available === false ? 'This server does not offer context for chats.' : !doc && !chatError ? 'Loading context...' : '',
      error: available === false ? '' : chatError,
      retry: Boolean(chatError || projectError) && !loading && !busy,
      busy: Boolean(busy) || (loading && !doc),
      foot: dirty() ? 'Unsaved notes' : budgetDirty() ? 'Unsaved budget' : '',
      content: doc ? contentView(doc) : null,
      focus,
    };
  }

  function changed() {
    snap = compute();
    for (const fn of listeners) fn();
  }

  // ------------------------------------------------------------ server
  function loadChat() {
    const asked = pick();
    const url = scope && registry() ? chatContextUrl(scope.project, scope.chat, '', asked) : null;
    if (!url) return Promise.resolve();
    readPick = JSON.stringify(asked);
    readChat?.abort();
    const ctl = new AbortController();
    readChat = ctl;
    const at = gen;
    loading = true;
    changed();
    return request(url, { signal: ctl.signal }).then((r) => {
      if (at !== gen || readChat !== ctl) return;
      readChat = null;
      loading = false;
      if (r.ok) {
        const d = parseChatContext(r.data);
        available = true;
        if (d.valid) doc = d;
        chatError = d.valid ? '' : UNREADABLE;
        if (d.valid) syncBudget();
      } else if (unsupported(r.status)) {
        available = false;
        doc = null;
        chatError = '';
      } else {
        // a failed read keeps what was shown and says so in the line
        if (available === null) available = true;
        chatError = contextError(r.status, r.data);
      }
      changed();
    });
  }

  function loadProject() {
    // a change on its way answers with the project document; a read started meanwhile could land later and be older
    const url = scope && registry() && isOpen && !PROJECT_KINDS.has(busy) ? contextUrl(scope.project) : null;
    if (!url) return Promise.resolve();
    readProject?.abort();
    const ctl = new AbortController();
    readProject = ctl;
    const at = gen;
    return request(url, { signal: ctl.signal }).then((r) => {
      if (at !== gen || readProject !== ctl) return;
      readProject = null;
      const p = r.ok ? parseProjectContext(r.data) : null;
      if (p?.valid) {
        pdoc = p;
        projectError = '';
        syncNotes();
        syncBudget();
      } else {
        projectError = r.ok ? UNREADABLE : contextError(r.status, r.data);
      }
      changed();
    });
  }

  function refresh() {
    return Promise.all([loadChat(), loadProject()]);
  }

  // done: what the status line says once it worked, when the kind's own text does not fit. -> {} | { error } | { stale: true }
  async function act(kind, body = {}, done = '') {
    if (!scope || busy) return { stale: true };
    const project = PROJECT_KINDS.has(kind);
    const url = project ? contextUrl(scope.project, kind === 'budget' ? 'settings' : kind) : chatContextUrl(scope.project, scope.chat, kind);
    if (!url) return { stale: true };
    const at = gen;
    busy = kind;
    // a read still on its way would land on top of this answer; a failed change reads again what it cancelled
    const dropped = Boolean(readChat);
    readChat?.abort();
    readChat = null;
    loading = false;
    if (project) {
      readProject?.abort();
      readProject = null;
    }
    const where = STATUS_OF[kind] ?? 'action';
    status = { cross: QUIET, notes: QUIET, budget: QUIET, action: QUIET, [where]: { text: BUSY_TEXT[kind], tone: 'busy' } };
    notesError = '';
    budgetError = '';
    changed();
    const ctl = new AbortController();
    sending = ctl;
    const r = await request(url, { body, signal: ctl.signal });
    if (at !== gen) return { stale: true };
    sending = null;
    busy = null;
    crossPending = null;
    status = { ...status, [where]: QUIET };
    if (!r.ok) {
      const error = contextError(r.status, r.data);
      if (kind === 'notes') notesError = error;
      else status = { ...status, [where]: { text: error, tone: 'error' } };
      // the drawer was closed and opened again meanwhile, and its read waited for this answer
      if (project && !pdoc) loadProject();
      if (dropped) loadChat();
      changed();
      return { error };
    }
    let ok = true;
    if (project) {
      const p = parseProjectContext(r.data);
      ok = p.valid;
      if (p.valid) {
        pdoc = p;
        syncNotes({ force: kind === 'notes' });
        syncBudget({ force: kind === 'budget' });
        status = { ...status, [where]: { text: done || (kind === 'settings' ? crossText(p.settings.crossChat) : DONE_TEXT[kind]), tone: '' } };
      } else {
        status = { ...status, [where]: { text: UNREADABLE, tone: 'error' } };
        loadProject();
      }
      // the next turn's pack follows the project's settings and notes
      loadChat();
    } else {
      const d = parseChatContext(r.data);
      ok = d.valid;
      if (d.valid) {
        doc = d;
        available = true;
        chatError = '';
        status = { ...status, [where]: { text: DONE_TEXT[kind], tone: '' } };
        // the answer has no planner pick, so a Pipeline chat reads its document again with it
        if (pick()) loadChat();
      } else {
        status = { ...status, [where]: { text: UNREADABLE, tone: 'error' } };
        loadChat();
      }
    }
    changed();
    return ok ? {} : { error: UNREADABLE };
  }

  // ------------------------------------------------------------ notes
  function syncNotes({ force = false } = {}) {
    if (!pdoc || (!force && dirty())) return;
    notes = pdoc.notes.text;
    notesSnap = notes;
    notesInvalid = false;
    // a failed save that landed after the drawer closed is still shown when it opens again
    if (force) notesError = '';
  }

  async function saveNotes() {
    if (busy || !pdoc || !dirty()) return;
    const built = buildNotes(notes);
    if (built.error) {
      notesError = built.error;
      notesInvalid = true;
      want('context-notes');
      return changed();
    }
    const r = await act('notes', built.body);
    if (r.error && isOpen) {
      want('context-notes');
      changed();
    }
  }

  // ------------------------------------------------------------ budget
  // The control follows the documents until the human changes it; an override of this recipient wins over the
  // project rule, as on the server.
  function syncBudget({ force = false } = {}) {
    if (!doc || (!force && budgetDirty())) return;
    const s = budgetState(doc, pdoc);
    budget = { mode: s.mode, value: s.value, only: s.only };
    budgetSnap = budgetForm();
    budgetInvalid = false;
  }

  function budgetIdle() {
    budgetError = '';
    status = { ...status, budget: QUIET };
    budgetInvalid = false;
  }

  async function saveBudget() {
    if (busy || !pdoc || !doc) return;
    const built = buildBudget(budget, budgetState(doc, pdoc), pdoc);
    if (built.error) {
      budgetError = built.error;
      budgetInvalid = built.field === 'value';
      want(built.field === 'value' ? 'context-budget-value' : built.field === 'only' ? 'context-budget-only' : 'context-budget-mode');
      return changed();
    }
    const r = await act('budget', built.body);
    if (r.error && isOpen) {
      want('context-budget-value');
      changed();
    }
  }

  async function resetBudget() {
    if (busy || !pdoc || !doc) return;
    const r = await act('budget', buildBudgetReset(budgetState(doc, pdoc)).body, DONE_TEXT.budgetReset);
    if (!r.stale && isOpen) {
      want(snap.content?.budget.resetDisabled ? 'context-budget-value' : 'context-budget-reset');
      changed();
    }
  }

  // ------------------------------------------------------------ drawer
  function open() {
    if (!scope || !registry() || available === false) return false;
    isOpen = true;
    confirming = false;
    want('close');
    changed();
    refresh();
    return true;
  }

  function finish() {
    isOpen = false;
    readProject?.abort();
    readProject = null;
    pdoc = null;
    projectError = '';
    notesSnap = null;
    notes = '';
    // the control is filled from the documents again when the drawer opens
    budgetSnap = null;
    confirming = false;
    status = { cross: QUIET, notes: QUIET, budget: QUIET, action: QUIET };
    notesError = '';
    budgetError = '';
    changed();
  }

  function askReset(on) {
    confirming = on;
    want(on ? 'context-reset-cancel' : 'context-reset');
    changed();
  }

  // the Close button or the scrim: unsaved notes or budget ask first
  function requestClose() {
    if (!unsaved() || !confirm) return finish();
    const both = dirty() && budgetDirty();
    confirm({
      title: both ? 'Discard unsaved changes?' : dirty() ? 'Discard notes changes?' : 'Discard budget changes?',
      detail: both ? 'The project notes and the context budget you changed are not saved.' : dirty() ? 'The project notes you changed are not saved.' : 'The context budget you changed is not saved.',
      ok: 'Discard',
      action: () => {
        finish();
        return {};
      },
    });
  }

  // Escape: first it leaves the inline confirmation, then the drawer (asking first over unsaved changes).
  // -> true when the Escape was taken here and the drawer stays
  function escape() {
    if (confirming) {
      askReset(false);
      return true;
    }
    if (!unsaved() || !confirm) {
      finish();
      return false;
    }
    requestClose();
    return true;
  }

  // Another chat on screen (or none): everything of the old one is dropped and the new one read.
  function setScope(next) {
    const s = next?.project && next?.chat ? { project: next.project, chat: next.chat } : null;
    if (sameScope(s, scope) && Boolean(s) === Boolean(scope) && gen > 0) return;
    gen += 1;
    for (const c of [readChat, readProject, sending]) c?.abort();
    readChat = readProject = sending = null;
    scope = s;
    doc = null;
    pdoc = null;
    available = null;
    chatError = '';
    projectError = '';
    loading = false;
    busy = null;
    crossPending = null;
    confirming = false;
    budgetSnap = null;
    const c = findChat(getProjects(), scope);
    last = c ? { alive: ALIVE_STATUSES.has(c.status), runs: c.runs } : null;
    if (isOpen) finish();
    changed();
    loadChat();
  }

  // The sidebar's document changed: a run of this chat that finished (or a turn added meanwhile) changes the pack.
  function projects(navDoc) {
    if (!scope) return;
    const c = findChat(navDoc, scope);
    const now = c ? { alive: ALIVE_STATUSES.has(c.status), runs: c.runs } : null;
    const before = last;
    last = now;
    if (available !== false && before && now && !now.alive && (before.alive || before.runs !== now.runs)) loadChat();
    else changed();
  }

  // The Pipeline form's planner pick changed: a Pipeline chat's recipient is that pick, so its document is read
  // again. A Team chat's pick is always null, so it never is.
  function plannerChanged() {
    if (scope && available !== false && JSON.stringify(pick()) !== readPick) loadChat();
  }

  snap = compute();
  return {
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    setScope, projects, refresh, open, requestClose, escape, plannerChanged,
    render: changed,
    doc: () => doc,
    shown: () => Boolean(snap.line),
    setNotes(text) {
      notes = text;
      notesInvalid = false;
      notesError = '';
      status = { ...status, notes: QUIET };
      changed();
    },
    saveNotes,
    undoNotes() {
      syncNotes({ force: true });
      want('context-notes');
      changed();
    },
    setBudget(name, value) {
      // another mode keeps the budget it stands for
      if (name === 'mode' && BUDGET_MODES.includes(value) && doc) budget = { ...budget, mode: value, value: switchMode(value, budget.value, doc.model.window, pdoc?.defaults) };
      else budget = { ...budget, [name]: value };
      budgetIdle();
      changed();
    },
    saveBudget, resetBudget,
    async setCross(on) {
      if (busy || !pdoc) return changed();
      crossPending = on;
      // a refused change shows the saved state again (crossPending ends with the answer)
      await act('settings', buildCrossChat(on).body);
      changed();
    },
    toggleReset() {
      if (busy || !doc) return;
      askReset(!confirming);
    },
    cancelReset: () => askReset(false),
    async confirmReset() {
      if (busy || !confirming) return;
      const r = await act('reset');
      if (r.stale) return;
      confirming = false;
      if (isOpen) want('context-reset');
      changed();
    },
    async restore() {
      if (busy || !doc?.reset) return;
      const r = await act('restore');
      // the button goes once the marker is gone
      if (!r.stale && isOpen) {
        want(doc?.reset ? 'context-restore' : 'context-reset');
        changed();
      }
    },
    retry() {
      chatError = '';
      projectError = '';
      refresh();
    },
  };
}

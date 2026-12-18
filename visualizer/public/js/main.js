import { createState, receive, roleOf, interruptedView } from './state.js';
import { startFeed } from './feed.js';
import { createDashboard } from './dashboard.js';
import { createPipeline } from './pipeline.js';
import { createLog } from './log.js';
import { createControlPanel, postJson, store as prefStore } from './control-panel.js';
import { createTaskHost } from './task-host.js';
import { createLanes } from './lanes.js';
import { createChatPanel } from './chat-panel.js';
import { createAccountsPanel } from './accounts-panel.js';
import { createModelPickerStore } from './model-picker-store.js';
import { accountsMissing } from './accounts.js';
import { createAgentsPanel } from './agents-panel.js';
import { createDreamingPanel } from './dreaming-panel.js';
import { createGitStore } from './git-store.js';
import { createGoalStore } from './goal-store.js';
import { createSkillsStore } from './skills-store.js';
import { createContextPanel } from './context-panel.js';
import { createUndo } from './undo-panel.js';
import { createApprovals } from './approval-panel.js';
import { layoutStore } from './layout-store.js';
import { CLIENT_HEADERS } from './control.js';
import { createScope, parseHash, hashFor, pickScope, scopeGone, scopedUrl, findChat, findProject, chatEngine, streamSuffix, isTaskScope } from './scope.js';
import { createPipelineFormStore } from './pipeline-form-store.js';
import { trustKey, migrateChatTrust } from './trust.js';
import { createPipelineView } from './pipeline-view.js';
import { createNav } from './nav.js';
import { createThread } from './thread.js';
import { createTabs } from './tabs.js';
import { createWindowControls } from './window-controls.js';
import { createTopbarStore } from './topbar-store.js';
import { createChatHeadStore } from './chat-head-store.js';
import { createViewbarStore } from './viewbar-store.js';
import { createViewMode, createDock } from './view-mode.js';
import { createChatView } from './chat-view.js';
import { createTeamTranscript, teamChatEvent } from './chat-adapter-team.js';
import { createTeamJournal } from './team-journal.js';
import { currentQuestion, pipelineChatAdapter } from './chat-adapter-pipeline.js';
import { teamRunView, pipelineRunView, boardSummary, liveTails, liveTargets } from './activity-model.js';
import { createFolds } from './folds.js';
import { createSidePanel } from './side-panel.js';
import { createViewBar } from './viewbar.js';
import { createMcpStore } from './mcp-store.js';
import { createSettingsStore } from './settings-store.js';
import { createSettingsPage } from './settings-page.js';
import { createUpdateStore } from './update-store.js';
import { createVoiceSettingsStore } from './voice-settings-store.js';
import { island } from './islands.js';
import { createDictation } from './dictation.js';
import { createRunRail } from './run-rail.js';
import { createActivityStore, createVisibility } from './activity-store.js';
import { createToolActivity } from './tool-activity.js';
import { createLivePoll } from './live-poll.js';
import { createAgentStreams, mergeLive } from './agent-stream.js';
import { createThoughtLog, thoughtColumns, pipelineThoughtColumns } from './thoughts.js';
import { createThinkingView } from './thinking-view.js';
import { createChatLive } from './chat-live.js';

const params = new URLSearchParams(location.search);
const mode = params.has('demo') ? 'demo' : params.has('live') ? 'live' : 'auto';
const speed = Number(params.get('speed')) || 1;
const seek = Math.max(0, Number.parseInt(params.get('seek') ?? '0', 10) || 0);
const REFRESH_NAV_ON = new Set(['run_started', 'run_finished', 'hitl_request', 'hitl_response']);

if (typeof globalThis.__TAURI__?.window?.getCurrentWindow === 'function') await layoutStore.connect();

const $ = (id) => document.getElementById(id);
// first: the desktop window has no other way to be moved or closed, whatever fails further down
// the top bar is an island; the modules that own its parts fill this store (topbar-store.js)
const topbar = createTopbarStore();
// the chat header is an island too: thread.js, view-mode.js and the run rail fill its parts (chat-head-store.js)
const head = createChatHeadStore();
// the workspace toolbar's view buttons (viewbar-store.js)
const viewbar = createViewbarStore();
createWindowControls({ topbar });
// a pipeline chat has a run once its run list has one; the team's reducer state knows nothing of it
const dashboard = createDashboard({ hasRun: () => (engine === 'pipeline' ? Boolean(pipelineView.chat().list?.runs.length) : null) });
island('dashboard').then((mount) => mount({ runline: $('runline-island'), alert: $('alert-island') }, { store: dashboard }));
// the Agents section's row of cards (pipeline.js is its store) is part of the Dashboard's work column island
const pipeline = createPipeline();
// the event log (log.js is its store) is part of the activity panel island, mounted with the Messages tab below
const log = createLog();
const visible = createVisibility();
const chatVisible = createVisibility();
const toolActivity = createToolActivity();

// null until /api/projects answered: a server without projects keeps the unscoped routes of a single hive
const scope = createScope(null);
// a task chat on screen (docs/CONTROL.md "Task chats"): the team's stream and routes, without project, plan or gates
const taskOn = () => projectsMode && isTaskScope(scope.get());
// whether a task chat runs on this computer: a per-viewer choice kept per chat
const taskHost = createTaskHost(prefStore);
globalThis.addEventListener?.('storage', (event) => {
  if (event.storageArea === globalThis.localStorage) taskHost.storageChanged(event.key);
});
let projectsMode = false;
let live = createState();
// an archived run on screen instead of the live one: { runId, state, run }
let replay = null;
const current = () => replay?.state ?? live;
let frame = 0;
let control = null;
let accounts = null;
let agents = null;
let feed = null;
let nav = null;
let thread = null;
let bound = false;
// the engine of the chat on screen: 'team' (the event stream and the dashboard) or 'pipeline' (the pipeline view)
let engine = 'team';
// what the Chat view is drawn from: the live run's events the adapter reads, and whether the newest of them
// was history (a chat that was just opened replays its run) or happened now
const journal = createTeamJournal();
let catchingUp = true;
let entries = [];
const teamTranscript = createTeamTranscript();
let entriesKey = '';
// the same for a pipeline chat: what its view last loaded was the run as the page found it
let pipelineHistory = true;
// how the event stream stands (feed.js); only a live one has a run whose models can be listened to
let feedMode = 'connecting';

function forgetLive() {
  live = createState();
  journal.reset();
  catchingUp = true;
}

// Chat routes of the chat on screen. Without a chat (no project yet, or a project without chats) only the
// control document is read, for the Accounts and New run buttons; nothing else has anywhere to go. A pipeline
// chat has none of the team routes either: its runs go through the pipeline view.
function urlFor(suffix) {
  if (!projectsMode || (scope.get()?.chat && (engine !== 'pipeline' || ['runs', 'control'].includes(suffix)))) return scope.url(suffix);
  return suffix === 'control' ? '/api/control' : null;
}
const readOnlyView = () => Boolean(replay) || (projectsMode && (!scope.get()?.chat || engine === 'pipeline'));
const models = createModelPickerStore({
  openAccounts: (opts) => accounts?.open(opts), canOpenAccounts: () => Boolean(accounts?.available()),
});
const chat = createChatPanel({
  getState: current,
  // a replay reads like a recording: the transcript only, nobody to message
  getControl: () => {
    const snap = control?.snapshot() ?? null;
    return snap && readOnlyView() ? { ...snap, mode: 'demo' } : snap;
  },
  refresh: () => control?.refresh(),
  url: urlFor,
  // whether the Messages tab is on screen: news that comes in elsewhere stays marked until it is
  shown: () => activity.current() === 'chat',
  onChange: () => chatView.render(),
});
// Chat | Dashboard (Details in a pipeline chat): the conversation is always the live chat, so an earlier run on
// screen gives way to it
const viewMode = createViewMode({
  head,
  onChange: (next) => {
    chatVisible.set(next === 'chat');
    if (next === 'chat') {
      thread?.live();
      if (engine === 'pipeline') pipelineView.live();
    }
    control?.render();
  },
});

// The conversation of the chat on screen: its earlier runs, the live run and what was sent but not echoed yet.
// A pipeline chat's comes from what its view polls.
function chatEntries() {
  const mixed = findChat(nav?.doc(), scope.get())?.mixed;
  const c = pipelineView.chat();
  const outbox = chat.steering.pending();
  const task = taskOn();
  const runControl = control?.snapshot();
  const gone = Boolean(runControl?.gone);
  const pending = engine === 'team' && runControl?.gates.on ? runControl.control?.pendingHuman : null;
  const key = [engine, mixed, task, c.version, live.runId, journal.version(), gone, thread?.version() ?? 0,
    pending?.runId, pending?.requestSeq, JSON.stringify(outbox)].join('|');
  if (key !== entriesKey) {
    entriesKey = key;
    const pipe = engine === 'pipeline' || mixed ? pipelineChatAdapter(c) : [];
    const team = engine === 'team' || mixed ? teamTranscript({ events: journal.events(), archives: thread?.archives(), state: gone ? { ...live, status: 'exited' } : live,
      runs: thread?.runs() ?? [], outbox, replyFrom: task ? 'pam' : 'michael' }) : [];
    if (pending && pending.runId === live.runId) {
      const row = team.find(x => x.kind === 'question' && x.id === 'ask-' + pending.runId + '-' + pending.requestSeq);
      if (row?.tone === 'warn') row.docked = true;
    }
    entries = [...team, ...pipe];
    if (mixed) {
      const starts = new Map([...entries].reverse().map(e => [e.runId, e.ts ?? '']));
      entries.sort((a, b) => starts.get(a.runId).localeCompare(starts.get(b.runId)));
    }
  }
  return entries;
}
const chatView = createChatView({
  // the message names the milestones; the Plan panel is where the plan is read
  plan: { brief: true, open: () => side.set('plan', { focus: true }) },
  getEntries: chatEntries,
  currentRunId: () => (engine === 'pipeline' ? pipelineView.chat().current : live.runId),
  loadRun: (runId) => (pipelineView.chat().list?.runs.some(r => r.runId === runId) ? pipelineView.loadRun(runId) : thread.loadRun(runId)),
  announce: (text, kind) => {
    // a page that can answer the question says so itself when its answer panel opens
    if (kind === 'question' && engine !== 'pipeline' && control.snapshot().gates.on && !readOnlyView()) return;
    $('control-announcer').textContent = text;
  },
  // a pipeline gate is decided in Details, where the plan, the diff and the evidence are; a team question in the
  // answer panel docked under the transcript
  ask: (entry) => (engine !== 'pipeline' || !currentQuestion(entry, pipelineView.chat().run) ? null : {
    label: 'Review and decide',
    open() {
      viewMode.set('dashboard', { remember: false });
      pipelineView.review();
    },
  }),
});
// the composer that messages a running agent: the Messages composer's session, mounted a second time
const steering = chat.steering.mount({
  ids: { form: 'chat-view-form', to: 'chat-view-to', text: 'chat-view-input', count: 'chat-view-count', send: 'chat-view-send', block: 'chat-view-block', status: 'chat-view-status' },
  shown: ({ enabled, alive }) => enabled && alive && viewMode.get() === 'chat',
  onSent: () => chatView.toBottom(),
});
// the composers are islands: their forms are found by id when the focus is handed on
const dock = createDock([
  { form: 'followup', field: 'followup-text' },
  { form: 'chat-view-form', field: 'chat-view-input' },
], () => $('chat-view-scroll'));
// the tabs of the activity panel, and the panel itself: the event log, the Messages transcript with the inboxes and
// the composer (an island)
const activity = createTabs({
  onSelect: (name) => (name === 'events' ? log.reveal() : name === 'chat' ? chat.reveal() : null),
});
island('activity-panel').then((mount) => mount($('activity-island'), { stores: { tabs: activity, log, chat, dashboard, visible } }));
// a lane's Message button opens the Messages tab with the composer
const lanes = createLanes();
lanes.setMessageable((id) => chat.canMessage(id));
// What the header, cards and lanes show: the reducer state, or the interrupted view of it once the run's
// process is gone without a run_finished. The event log always shows the events as they are.
let interrupted;
function view() {
  if (replay) return replay.state;
  const snap = control?.snapshot();
  if (!snap?.gone) {
    interrupted = null;
    return live;
  }
  const { finishedAt: at, exitCode } = snap.control.lastExit ?? {};
  if (interrupted?.live !== live || interrupted.at !== at || interrupted.exitCode !== exitCode) {
    interrupted = { live, at, exitCode, state: interruptedView(live, { at, exitCode }) };
  }
  return interrupted.state;
}

// Live activity (.enma/live-activity-contract.md): what the agents do now, the board and the usage, as one run view
// that the rail of the Chat view and the panels of the Dashboard and of Details all draw. The model text comes from
// each working agent's stream; the /live poll stands in for every agent whose stream is not open.
const liveWanted = () => engine === 'team' && !replay && feedMode === 'live' && ['planning', 'running', 'paused'].includes(live.status) && !control?.snapshot().gone;
const streams = createAgentStreams({
  url: (runId, instanceId) => urlFor(streamSuffix(runId, instanceId)),
  onChange: () => schedule(),
});
const livePoll = createLivePoll({
  url: () => urlFor('live'),
  wanted: () => liveWanted() && streams.fallback(),
  onChange: () => schedule(),
});
const liveNow = () => mergeLive(livePoll, streams);
function runView() {
  if (engine === 'pipeline') return pipelineRunView(pipelineView.activity());
  return teamRunView({ state: view(), live: replay ? null : liveNow(), runs: thread?.runs() ?? [] });
}
// What the agents reasoned and wrote, saved with the run: asked for while the Thinking view is open.
const thoughtLog = createThoughtLog({
  url: (runId) => (engine === 'team' && runId ? urlFor(`runs/${encodeURIComponent(runId)}/thoughts`) : null),
  onChange: () => schedule(),
});
const thinking = createThinkingView({ onToggle: () => renderActivity(), viewbar });
island('thinking').then((mount) => mount($('think-island'), { think: thinking }));
const chatLive = createChatLive({ openThinking: () => thinking.open() });
// the transcript of the Chat view, with the agents working now at its end, is an island
chatVisible.set(viewMode.get() === 'chat');
island('chat-view').then((mount) => mount($('chat-view-island'), { store: chatView, live: chatLive, visible: chatVisible }));
function renderThinking(rv) {
  chatLive.render(rv);
  thoughtLog.want(engine === 'team' ? rv.runId : null, { live: rv.live, open: thinking.isOpen() });
  if (!thinking.isOpen()) return;
  const log = thoughtLog.get();
  const saved = engine === 'team' && !log.off;
  const columns = engine === 'pipeline'
    ? pipelineThoughtColumns(rv.agents, pipelineView.chat().run?.events ?? [])
    : thoughtColumns({
        agents: rv.agents, thoughts: log.runId === rv.runId ? log.thoughts : [], saved, state: view(),
        tools: replay?.toolEvents ?? journal.events(),
        tails: replay ? null : liveTails(liveNow(), rv.runId),
      });
  thinking.render({ runId: rv.runId, columns, off: !saved, live: rv.live });
}
// Settings and the top bar (with its update line) are Astryx islands; the stores stay here.
// The control panel comes later; without one a model is deleted without asking.
{
  const voice = createDictation();
  const deps = {
    settings: createSettingsStore(), mcp: createMcpStore(), page: createSettingsPage({ topbar }), updates: createUpdateStore(),
    voice: voice ? createVoiceSettingsStore({ voice }) : null,
    confirm: (opts) => (control ? control.confirm(opts) : opts.action()),
    returnFocus: viewbar.target('settings'),
  };
  island('settings').then((mount) => {
    const settings = mount($('settings-island'), deps);
    viewbar.on('settings', settings.open);
  });
  island('topbar').then((mount) => mount($('topbar-island'), { store: topbar, updates: deps.updates }));
}
createViewBar({ topbar, head, viewbar });
island('viewbar').then((mount) => mount($('viewbar-island'), { store: viewbar }));
// the boards (dashboard, pipeline view, the sheet) and the usage tables are islands drawn from this store
const boardsView = createActivityStore();
const side = createSidePanel({
  onChange: () => renderActivity(), onPlan: (has) => boardsView.setPlan(has), viewbar,
  onRetry() {
    if (engine === 'pipeline') pipelineView.retryChanges();
    else { teamDiff = null; renderActivity(); }
  },
});
island('side').then((mount) => mount($('side-island'), { side }));
island('activity').then((mount) => mount({
  sheet: $('board-sheet-island'),
}, { store: boardsView }));
// the Dashboard's work column: the Agents row, the lanes, the board and cost and usage, each a section that folds
const folds = createFolds();
folds.subscribe(() => {
  if (visible.snapshot() && folds.snapshot().agents) pipeline.render(view());
});
island('dash').then((mount) => mount($('dash-main-island'), {
  stores: { folds, flow: pipeline, lanes, boards: boardsView, dashboard, visible, tools: toolActivity },
  actions: {
    // a lane's Message button opens the Messages tab with the composer
    message: (id) => {
      activity.select('chat');
      chat.compose(id);
    },
    inspect(id) {
      activity.select('events');
      log.inspect(id);
    },
    openPlan: () => side.set('plan', { focus: true }),
  },
}));
// tool calls of the live run that wait for a human: one card each under the answer panel
const approvals = createApprovals({
  onPending: pending => control.onToolApproval(pending),
  url: () => (engine === 'team' ? urlFor('approvals') : null),
  wanted: () => !readOnlyView() && Boolean(control?.snapshot().gates.alive),
  getState: () => live,
  announce: (text) => { $('control-announcer').textContent = text; },
  onChange: () => schedule(),
});
island('approvals').then((mount) => mount($('approvals-island'), { store: approvals }));
// a finished team run's restore point: "Undo these changes" under its outcome
const undo = createUndo({
  getProjects: () => nav?.doc() ?? null,
  confirm: (opts) => control.confirm(opts),
  active: () => (control?.snapshot().gates.recovery ? 'recovery' : control?.snapshot().gates.alive ? 'run' : null),
  announce: (text) => { $('control-announcer').textContent = text; },
  onChange: () => schedule(),
  // the folder is not what it was: the sidebar reads its counts again. The run's diff is what the run did and stays;
  // the Changes panel says above it that the run was undone, from the points read again.
  onUndone: () => {
    nav?.refresh();
    schedule();
  },
});
const rail = createRunRail({
  initiallyCollapsed: true,
  head,
  undo,
  viewMode: () => viewMode.get(),
  liveOff: () => livePoll.off() && !streams.serving(),
  // a pipeline run's changes wait as a patch until they are approved, so only a team run names the folder
  // a task run's private folder is not where its changes are: it works on the computer through commands
  folder: () => (engine === 'team' && !taskOn() ? view().workspace || findProject(nav?.doc(), scope.get()?.project)?.workspace || null : null),
  openChanges: () => side.set('changes', { focus: true }),
  hasBoard: () => !taskOn(),
  earlier: () => Boolean(replay),
  openBoard: () => {
    if (boardsView.sheetOpen()) return;
    renderActivity();
    boardsView.openSheet();
  },
});
island('rail').then((mount) => mount({ rail: $('rail-island'), line: $('live-line-island') }, { rail, undo }));

// Everything that reads the run view, after the state or a poll changed.
function renderActivity(v = view()) {
  const rv = runView();
  const summary = rv.board.total ? boardSummary(rv.board) : '';
  // a pipeline chat's live board and usage are part of its view (an island), drawn from boardsView
  if (visible.snapshot()) {
    lanes.render(v, rv);
    toolActivity.set(replay?.toolEvents ?? journal.events(), v, { clipped: !replay && journal.clipped(), ended: Boolean(replay) || v.status === 'exited' });
  }
  boardsView.set(rv, summary, engine, taskOn());
  rail.render(rv);
  renderThinking(rv);
  side.render(rv, engine === 'pipeline' ? pipelineView.changes() : teamChanges(rv, summary), engine === 'pipeline' ? '' : undo.note(rv.runId), { replay: Boolean(replay), engine });
  streams.sync({ runId: rv.runId, targets: engine === 'team' && !replay ? liveTargets(view()) : [], on: liveWanted() });
  livePoll.sync();
  approvals.sync();
}

// The line diff of a team run, for the Changes side panel: what the run integrated so far, read from its private
// repository. Asked for while the panel is open, and again when the board moved (a milestone was integrated).
// A run that kept no diff (404: it ran without worktrees) leaves the panel its list of files.
let teamDiff = null;
function teamChanges(rv, progress) {
  if (side.get() !== 'changes' || !rv.runId) return teamDiff?.runId === rv.runId ? teamDiff : null;
  const url = urlFor(`runs/${encodeURIComponent(rv.runId)}/diff`);
  if (!url) return null;
  const key = JSON.stringify([url, progress, rv.live]);
  if (teamDiff?.key === key) return teamDiff;
  const mine = { key, runId: rv.runId, loading: true, content: '', truncated: false, error: '' };
  teamDiff = mine;
  fetch(url, { headers: CLIENT_HEADERS, cache: 'no-store' })
    .then(async (res) => (res.ok ? res.json() : res.status === 404 ? null : Promise.reject(new Error(`HTTP ${res.status}`))))
    // known: the run has a diff to read, even when it is empty
    .then((doc) => Object.assign(mine, { loading: false, known: typeof doc?.content === 'string', content: typeof doc?.content === 'string' ? doc.content : '', truncated: doc?.truncated === true }),
      (err) => Object.assign(mine, { loading: false, error: `It could not be loaded (${err.message}).` }))
    .then(() => { if (teamDiff === mine) renderActivity(); });
  return mine;
}

const pipelineView = createPipelineView({
  onReview: (gate, current) => control.onReview(gate, () => engine === 'pipeline' && !replay && current()),
  confirm: (opts) => control.confirm(opts),
  openRun: (target, onStarted, { task, problem } = {}) => control.openRun({ engine: 'pipeline', target, onStarted, task, problem }),
  onChange: () => nav?.refresh(),
  // the one poller of a pipeline chat feeds the Chat view too
  onUpdate: ({ history }) => {
    pipelineHistory = history;
    schedule();
  },
});
// a pipeline chat's main area is an island; its live board and usage come from boardsView
island('pipeline').then((mount) => mount($('pipeline-island'), { view: pipelineView, boards: boardsView, openChanges: () => side.set('changes', { focus: true }), onStart: () => { if (pipelineView.canStart()) openProjectRun(); } }));

// a new planner pick changes the recipient of a Pipeline chat's context
const pipelineForm = createPipelineFormStore({ onPlanner: () => context.plannerChanged() });
function projectRunTarget() {
  const here = scope.get();
  const project = findProject(nav.doc(), here.project);
  return { title: 'New run', project: here.project, workspace: project.workspace,
    start: (body) => postJson(scopedUrl(here, 'runs'), body),
    startPipeline: (body) => postJson(scopedUrl(here, 'pipeline/runs'), body) };
}

function openProjectRun(opts = {}) {
  const mine = scope.gen();
  control.openRun({ ...opts, target: projectRunTarget(), sameChat: true, onStarted: () => {
    if (mine !== scope.gen()) return;
    opts.onStarted?.();
    nav.refresh();
  } });
}

control = createControlPanel({
  dashboard, pipeline, lanes, models, getState: current, pipelineForm, topbar,
  url: urlFor,
  chatKey: (requested = 'team') => {
    const here = scope.get();
    const chat = findChat(nav?.doc(), here);
    if (!chat || taskOn() || nav.doc()?.mode !== 'registry') return trustKey(here, { projects: projectsMode });
    if (!chat.mixed) migrateChatTrust(prefStore, here, chat.engine ?? 'team');
    return trustKey(here, { engine: requested });
  },
  workspace: () => (projectsMode ? findProject(nav?.doc(), scope.get()?.project)?.workspace || null : null),
  limits: () => nav?.doc() ?? null,
  replaying: () => Boolean(replay),
  // without a chat on screen, New run starts a chat (or asks for a project first). The drawer of the chat on
  // screen is only right while that chat has a route to start a run at.
  onNewRun: () => {
    if (projectsMode && nav.doc()?.mode === 'registry' && scope.get()?.chat && !taskOn()) {
      if (topbar.snapshot().newRun.disabled || (engine === 'pipeline' && !pipelineView.canStart())) return true;
      openProjectRun();
      return true;
    }
    // a task chat starts its next run in the task form; a run in progress says why it cannot
    if (taskOn() && scope.get()?.chat) {
      if (topbar.snapshot().newRun.disabled) return false;
      nav.openTask(scope.get());
      return true;
    }
    if (urlFor('runs')) return false;
    const p = scope.get()?.project;
    if (p) nav.newChat(p);
    // nothing selected: an instruction for this computer first, where the server has task chats
    else if (nav.hasTasks()) nav.newTask();
    else nav.newProject();
    return true;
  },
  // the control poll changes whether the run is gone and who can be messaged, so the views follow it
  onRender: () => {
    const v = view();
    const settle = dock.hold();
    dashboard.render(v);
    visible.set(engine !== 'pipeline' && viewMode.get() === 'dashboard' && Boolean(v.runId));
    if (visible.snapshot()) {
      if (folds.snapshot().agents) pipeline.render(v);
      log.render(v);
    }
    renderActivity(v);
    chat.render();
    accounts?.render();
    agents?.render();
    thread?.render();
    chatView.render({ quiet: engine === 'pipeline' ? pipelineHistory : catchingUp });
    settle();
  },
});
island('confirm').then((mount) => mount($('confirm-island'), { store: control.confirmStore }));
island('run').then((mount) => mount($('run-island'), { form: control.runForm, picker: models, pipe: pipelineForm, onSubmit: control.submitRun }));
island('run-panels').then((mount) => mount({ hitl: $('hitl-island'), exit: $('exit-island'), recovery: $('recovery-island'), empty: $('empty-island') }, { store: control.panels }));
accounts = createAccountsPanel({
  getControl: () => control.snapshot(), confirm: control.confirm, topbar,
  onChange: (list) => {
    models.setAccounts(list);
    thread?.render();
  },
});
island('accounts').then((mount) => mount($('accounts-island'), { store: accounts.store }));
// a created, changed or deleted agent changes the gates and agent defaults the New run drawer offers
agents = createAgentsPanel({ getControl: () => control.snapshot(), confirm: control.confirm, onChange: () => control.refresh(), topbar });
island('agents').then((mount) => mount($('agents-island'), { store: agents.store }));
// a project's Dreams: opened from the sidebar, never moves the page to another chat
const dreams = createDreamingPanel({
  confirm: control.confirm,
  getProjects: () => nav?.doc() ?? null,
  announce: (text) => { $('control-announcer').textContent = text; },
});
island('dreams').then((mount) => mount($('dreams-island'), { store: dreams.store }));
const git = createGitStore();
island('git').then((mount) => mount($('git-island'), { store: git }));
const goal = createGoalStore();
island('goal').then((mount) => mount($('goal-island'), { store: goal, openChat(target) {
  navigate(target);
  thread.live();
  nav.view.act.chosen();
} }));
// a project's Pipeline skills: opened from the sidebar next to Dreams, Registry only
const skills = createSkillsStore({
  confirm: control.confirm,
  getProjects: () => nav?.doc() ?? null,
  announce: (text) => { $('control-announcer').textContent = text; },
});
island('skills').then((mount) => mount($('skills-island'), { store: skills }));
// what the next turn of the chat on screen receives: the line in the follow-up composer and its drawer
const context = createContextPanel({
  getProjects: () => nav?.doc() ?? null,
  confirm: control.confirm,
  plannerModel: () => pipelineForm.plannerPick(),
});
island('context').then((mount) => mount($('context-island'), { store: context.store }));

function render() {
  frame = 0;
  control.render();
}

// Bursts (a reconnect replays the whole file) are coalesced into one render per frame.
function schedule() {
  if (!frame) frame = requestAnimationFrame(render);
}

function onEvent(raw, { instant }) {
  const prev = live;
  const { event, state } = receive(live, raw);
  if (state === prev) return;
  live = state;
  journal.append(event, prev, live);
  catchingUp = Boolean(instant);
  if (!replay) {
    if (live.runId !== prev.runId) pipeline.clear();
    // instance mailboxes animate between their role cards
    if (visible.snapshot() && folds.snapshot().agents && event.type === 'hive_write' && !instant) pipeline.animateMessage(roleOf(event.from, live), roleOf(event.to, live), event.kind);
    if (visible.snapshot() && folds.snapshot().agents && event.type === 'chat_message' && !instant) pipeline.animateMessage(roleOf(event.from, live), roleOf(event.to, live), 'message');
  }
  control.onEvent(event, { instant });
  if (projectsMode && REFRESH_NAV_ON.has(event.type)) nav.refresh();
  thread?.onEvent(event);
  schedule();
}

const onMode = (m, info) => {
  feedMode = m;
  dashboard.setMode(m, info);
  control.setMode(m);
};

// Shows another chat: the old stream is closed and every client-side trace of it dropped. Runs keep going.
function bind(next) {
  if (!scope.set(next) && bound) return;
  bound = true;
  feed?.stop();
  feed = null;
  forgetLive();
  replay = null;
  teamDiff = null;
  side.project(next?.project);
  // before the control panel reads its url again
  applyEngine();
  pipeline.clear();
  control.reset();
  control.setReadOnly(readOnlyView());
  chat.reset();
  chatView.reset();
  livePoll.reset();
  streams.reset();
  approvals.reset();
  rail.reset();
  chatLive.reset();
  thinking.reset();
  thread.setScope();
  // a task chat has no project context or notes, and no restore point to undo
  context.setScope(taskOn() ? null : scope.get());
  undo.setScope(taskOn() ? null : scope.get());
  nav.render();
  attach();
  schedule();
}

// -> true when the chat on screen turned out to have another engine than the one shown
function applyEngine() {
  const next = projectsMode ? chatEngine(nav.doc(), scope.get()) : 'team';
  const changed = next !== engine;
  engine = next;
  document.body.dataset.engine = next;
  // the second view of a pipeline chat is its pipeline view; a task chat's has its agent, events and usage, no plan
  const task = taskOn();
  viewMode.name(next === 'pipeline' ? 'Details' : task ? 'Activity' : 'Dashboard');
  side.hide(task ? ['plan', 'changes'] : []);
  if (task) document.body.dataset.task = 'true';
  else delete document.body.dataset.task;
  pipelineHistory = true;
  return changed;
}

// A team chat follows its event stream; a pipeline chat has no stream, its view polls the pipeline routes.
function attach() {
  feed?.stop();
  feed = null;
  if (engine === 'pipeline') {
    pipelineView.show(scope.get(), findProject(nav.doc(), scope.get()?.project)?.workspace ?? '');
    return;
  }
  if (findChat(nav?.doc(), scope.get())?.mixed) pipelineView.show(scope.get(), '', true);
  else pipelineView.hide();
  const url = urlFor('events');
  if (url) feed = startFeed({ mode: 'live', url, headers: CLIENT_HEADERS, onEvent, onMode });
}

// The hash names the chat; a missing or unknown one falls back to the most recent chat.
function follow({ replace = false } = {}) {
  const doc = nav.doc();
  const wanted = parseHash(location.hash);
  const next = pickScope(doc, wanted);
  const hash = hashFor(next);
  if (hash && location.hash !== hash) history.replaceState(null, '', hash);
  else if (!hash && replace && location.hash) history.replaceState(null, '', location.pathname + location.search);
  bind(next);
}

function navigate(next) {
  const hash = hashFor(next);
  if (hash && location.hash !== hash) history.pushState(null, '', hash);
  follow();
}

function onReplay(next) {
  replay = next;
  pipeline.clear();
  control.setReadOnly(readOnlyView());
  render();
}

nav = createNav({
  topbar, viewbar,
  taskHost,
  getScope: () => scope.get(),
  navigate,
  openRun: (opts) => control.openRun(opts),
  // a chat removed elsewhere (or the one on screen) moves the page to another one
  onProjects: (doc) => {
    dreams.projects(doc);
    skills.projects(doc);
    git.projects(doc);
    goal.projects(doc);
    // a run of the chat on screen that finished shows here first, for either engine
    context.projects(doc);
    undo.projects(doc);
    if (projectsMode && scopeGone(doc, scope.get())) follow({ replace: true });
    else if (projectsMode && bound && applyEngine()) {
      forgetLive();
      control.reset();
      control.setReadOnly(readOnlyView());
      chat.reset();
      chatView.reset();
      livePoll.reset();
      streams.reset();
      approvals.reset();
      rail.reset();
      undo.setScope(taskOn() ? null : scope.get());
      attach();
      thread.loadRuns();
      schedule();
    }
  },
  announce: (text) => { $('control-announcer').textContent = text; },
  openDreams: (projectId) => dreams.open(projectId),
  openGit: (projectId) => git.open(projectId, nav.doc()?.projects.find((p) => p.id === projectId)?.name),
  openGoal: ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) ? goal.open : null,
  openSkills: (projectId) => skills.open(projectId),
});
island('nav-dialogs').then((mount) => mount($('nav-dialogs-island'), { nav }));
island('sidebar').then((mount) => mount($('sidebar-island'), { nav }));
island('chat-head').then((mount) => mount($('chat-head-island'), { store: head }));
taskHost.subscribe(() => control.runForm.syncTaskHost());
thread = createThread({
  head,
  taskHost,
  confirm: (opts) => control.confirm(opts),
  scope, nav, control, onReplay,
  view: () => viewMode.get(),
  hasRun: () => Boolean(current().runId),
  onRuns: schedule,
  keepEvent: teamChatEvent,
  projectRun: {
    options: openProjectRun,
    hint: pipelineForm.routeHint,
    async start(prompt) {
      const mine = scope.gen();
      const target = projectRunTarget();
      const selected = await pipelineForm.route(prompt);
      if (mine !== scope.gen()) return { error: 'Another chat is open.' };
      if (selected?.error) return selected;
      if (selected === 'team') return control.startFollowUp(prompt);
      const next = engine === 'pipeline' ? pipelineView.nextRun() : null;
      const result = await control.startPipelineFollowUp(prompt, target);
      if (result.ok) next?.started(result);
      return result;
    },
  },
  pipeline: {
    gate() {
      const c = pipelineView.chat();
      return { loaded: c.loaded, active: c.active, runs: c.list?.runs.length ?? 0 };
    },
    note: () => pipelineView.chat().note,
    async start(task) {
      const next = pipelineView.nextRun();
      if (!next) return { error: 'A run of this chat is still going. Follow up once it has finished.' };
      const r = await control.startPipelineFollowUp(task, next.target);
      if (r.ok) next.started(r);
      return r;
    },
    options: (opts) => pipelineView.newRun(opts),
  },
  // the empty states of a fresh installation lead to Accounts; an unknown account list claims nothing
  accounts: {
    missing: () => accountsMissing(accounts, models.catalog()),
    open: () => accounts?.open({ returnTo: $('thread-empty-action') }),
  },
});
island('composers').then((mount) => mount({ followup: $('followup-island'), steer: $('steer-island') },
  { followup: thread.composer, context: context.store, steer: steering }));

render();
setInterval(() => dashboard.tick(), 1000);

if (mode === 'demo') {
  feed = startFeed({ mode, speed, seek, onEvent, onMode });
} else {
  nav.start().then((doc) => {
    if (!doc) {
      // an older server, or plain `scranton visualize`: one hive at /events, demo fallback as before
      feed = startFeed({ mode, speed, seek, onEvent, onMode });
      return;
    }
    projectsMode = true;
    thread.activate();
    onMode('connecting');
    follow({ replace: true });
    addEventListener('hashchange', () => follow());
    addEventListener('popstate', () => follow());
  });
}

// handy for poking at it from the console
globalThis.scranton = { get state() { return current(); }, get scope() { return scope.get(); }, get replay() { return replay; } };

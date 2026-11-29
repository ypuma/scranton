// The chat header: project and chat title, the run picker (the live run or a read-only replay of an earlier one)
// and the Follow up composer that starts the next run of the thread. It also holds what the Chat view shows of
// the chat's earlier runs: the run list and the events of the runs that were opened.
import { CLIENT_HEADERS, REQUEST_MAX } from './control.js';
import {
  findProject, findChat, parseRuns, runChoices, runEventsUrl, replayRun, replayError, detailError, composerGate, CHAT_STATUS,
} from './scope.js';
import { pipelineComposerGate, byteLength, taskBytesError, TASK_MAX_BYTES } from './pipeline-model.js';
import { shortcut } from './platform.js';
import { createChatHeadStore } from './chat-head-store.js';

const $ = (id) => document.getElementById(id);
const RUNS_ON = new Set(['run_started', 'run_finished']);
const PLACEHOLDER = 'Ask a question or describe a task...';
const HINT = 'Earlier turns of this chat are given to the team as context.';
const PIPELINE_HINT = 'Starts a pipeline run with the choices under Options.';

async function getDoc(url) {
  try {
    const r = await fetch(url, { cache: 'no-store', headers: CLIENT_HEADERS });
    return { status: r.status, doc: r.ok ? await r.json().catch(() => null) : null };
  } catch {
    return { status: 0, doc: null };
  }
}

// scope: the scope object of main.js. nav: the sidebar. control: the control panel.
// onReplay({ runId, state, run } | null): show an archived run, or the live one again.
// view(): 'chat' | 'dashboard', the view on screen. hasRun(): a run is on screen. onRuns(): the run list or an
// opened run changed. keepEvent(event): which events of an opened run are worth keeping.
// pipeline: the run composer of a pipeline chat, which starts runs through the pipeline routes:
//   { gate() -> { loaded, active, runs } (pipeline-model.js pipelineComposerGate), note() -> { text, tone } | null,
//     start(task) -> what control.startFollowUp answers, options({ task, problem, onStarted }) }
// accounts: { missing() -> true when nobody is signed in and no key is known, open() } for the empty states; null: none
// head: the chat header (chat-head-store.js), whose names, picker, empty state, banner and status line this fills
export function createThread({ scope, nav, control, onReplay, view = () => 'dashboard', hasRun = () => false, onRuns = null, keepEvent = () => true, pipeline = null, accounts = null, head = createChatHeadStore() }) {
  // The Follow up composer as its island draws it (visualizer/src/thread/followup.jsx): shown, off (a run is going),
  // its label, the text and its count, the hint under it, the status line, whether Open Options is offered, and
  // focus requests ('text', 'fix', 'status').
  const composerListeners = new Set();
  let draft = '';
  let invalid = false;
  let line = { text: '', tone: '' };
  let gateView = { hidden: true, disabled: true, label: 'Follow up', reason: '' };
  let hintText = '';
  let focusReq = { to: null, seq: 0 };
  let composerSnap = null;
  const drawComposer = () => {
    composerSnap = {
      shown: !gateView.hidden, off: gateView.disabled && !submitting, label: gateView.label, text: draft, invalid,
      count: pipelineChat() ? `${byteLength(draft)} / ${TASK_MAX_BYTES} bytes` : `${draft.length} / ${REQUEST_MAX}`,
      maxLength: REQUEST_MAX, placeholder: PLACEHOLDER, textDisabled: gateView.disabled && !submitting, sendDisabled: gateView.disabled,
      optionsDisabled: gateView.disabled, sendLabel: submitting ? 'Starting...' : gateView.label,
      fix: Boolean(problem) && !(gateView.disabled && !submitting), hint: hintText, status: line, focus: focusReq,
    };
    for (const fn of composerListeners) fn();
  };
  const wantComposer = (to) => {
    focusReq = { to, seq: focusReq.seq + 1 };
    drawComposer();
  };
  // the line under the composer: unchanged text is not drawn again
  const fSay = (text, tone = '') => {
    if (line.text === text && line.tone === tone) return;
    line = { text, tone };
    drawComposer();
  };
  let active = false;
  let runs = [];
  let runsKey = '';
  let runsGen = -1;
  let replay = null;
  let loading = null;
  let submitting = false;
  let emptyAction = null;
  // what the drawer has to fix before a follow-up can start: { error, field, fields }
  let problem = null;
  // runId -> the events of an earlier run the Chat view opened
  const details = new Map();
  // bumped whenever runs or details change, so a reader can tell without comparing them
  let version = 0;

  function changed() {
    version += 1;
    onRuns?.();
  }

  // the status line under the header
  const headStatus = (text, tone = '') => head.set('status', { text, tone });

  function loadRuns() {
    const url = scope.get()?.chat ? scope.url('runs') : null;
    // a pipeline chat lists its runs in the pipeline view
    if (!active || !url || findChat(nav.doc(), scope.get())?.engine === 'pipeline') return Promise.resolve();
    const mine = scope.gen();
    return getDoc(url).then(({ status, doc }) => {
      if (mine !== scope.gen()) return;
      const parsed = parseRuns(doc);
      runsGen = mine;
      if (parsed) runs = parsed;
      else if (status !== 0) headStatus(`The run history could not be loaded (HTTP ${status}).`, 'error');
      render();
      if (parsed) changed();
    });
  }

  // The events of an earlier run, fetched once per chat. -> { ok: true } | { error }
  async function loadRun(runId) {
    if (details.has(runId)) return { ok: true };
    const url = runEventsUrl(scope.get(), runId);
    if (!url) return { error: detailError(404) };
    const mine = scope.gen();
    const { status, doc } = await getDoc(url);
    if (mine !== scope.gen()) return { error: detailError(404) };
    if (!doc) return { error: detailError(status) };
    const events = (Array.isArray(doc.events) ? doc.events : []).filter((x) => x && typeof x === 'object' && x.runId === runId && keepEvent(x));
    if (!events.length) return { error: 'The server sent no events for this run.' };
    details.set(runId, events);
    changed();
    return { ok: true };
  }

  function fillPicker(shown) {
    const choices = runChoices(runs);
    // one choice is no choice: the picker is drawn once the chat has an earlier run to replay
    head.set('picker', {
      shown, choices, value: replay?.runId ?? loading ?? 'live', disabled: Boolean(loading) || choices.length < 2,
      title: choices.length < 2 ? 'This chat has no earlier runs yet' : 'Show the live run or replay an earlier one',
    });
  }

  function renderEmpty(doc, s) {
    const p = findProject(doc, s?.project);
    // before the first run: a run without a model fails at its first agent
    const missing = Boolean(accounts?.missing());
    if (!doc?.projects.length) {
      emptyAction = () => nav.newProject();
      return head.set('empty', {
        shown: true, title: 'No project yet.', detail: doc?.mode === 'single' ? '' : 'Create one for a folder on this computer; every project keeps its own chats.',
        action: doc?.mode === 'single' ? '' : '+ New project', accounts: missing,
      });
    }
    emptyAction = () => p && nav.newChat(p.id);
    head.set('empty', {
      shown: true, title: `No chat in ${p?.name ?? 'this project'} yet.`, detail: 'Start one with a goal for the agents.',
      action: doc.mode === 'single' || !p ? '' : '+ New chat', accounts: missing,
    });
  }

  function render() {
    const doc = nav.doc();
    const s = scope.get();
    if (!active) {
      // no projects (the demo recording, an older server): the head is the view switch alone, once a run is there
      head.set('thread', { shown: hasRun(), chat: false });
      head.set('name', { project: '', projectTitle: '', title: '', state: '', loud: false, rename: false });
      head.set('picker', { shown: false });
      return;
    }
    const chat = findChat(doc, s);
    const project = findProject(doc, s?.project);
    document.body.dataset.scope = chat ? 'chat' : 'none';
    head.set('thread', { shown: true, chat: Boolean(chat) });
    if (!chat) {
      renderEmpty(doc, s);
      head.set('name', {
        project: project?.name ?? '', projectTitle: [project?.name, project?.workspace].filter(Boolean).join('\n'), title: '', state: '', loud: false, rename: false,
      });
      head.set('picker', { shown: false });
      head.set('banner', { shown: false });
      gateView = { ...gateView, hidden: true };
      drawComposer();
      return;
    }
    head.set('empty', { shown: false });
    // a pipeline chat has its own run selector (Details) and starts its runs through the pipeline routes
    const isPipeline = chat.engine === 'pipeline';
    const status = CHAT_STATUS[chat.status] ?? CHAT_STATUS.idle;
    head.set('name', {
      // a cut name is read in full, over the folder as the sidebar says it; two lines of the title are drawn
      project: project?.name ?? '', projectTitle: [project?.name, project?.workspace].filter(Boolean).join('\n'), title: chat.title,
      state: `${status.glyph} ${status.label}`, loud: chat.status === 'needs_human' || chat.status === 'failed',
      // a single-mode server refuses renames (409 single_mode)
      rename: doc.mode !== 'single',
    });
    if (runsGen !== scope.gen()) runs = [];
    // the Chat view shows every run of the chat in one conversation, so it has no run to pick
    fillPicker(!isPipeline && view() !== 'chat');
    const n = replay ? runs.findIndex((r) => r.runId === replay.runId) + 1 : 0;
    head.set('banner', replay
      ? { shown: true, detail: [n ? `run ${n}` : '', replay.runId, replay.run?.goal ? `"${replay.run.goal}"` : ''].filter(Boolean).join(' · '), title: replay.run?.goal ?? replay.runId }
      : { shown: false, detail: '', title: '' });

    const snap = control.snapshot();
    const gate = isPipeline
      ? pipelineComposerGate({ enabled: Boolean(snap?.control?.enabled), mode: snap?.mode, view: view(), ...pipeline?.gate(), submitting })
      : composerGate({
        scoped: true, enabled: Boolean(snap?.control?.enabled), mode: snap?.mode, replaying: Boolean(replay),
        chatStatus: chat.status, alive: Boolean(snap?.gates?.alive), recovery: Boolean(snap?.gates?.recovery),
        runs: Math.max(chat.runs, runs.length), submitting, view: view(),
      });
    // the Chat view does not show the pipeline view's message line: what it says there is said under the head
    if (isPipeline) {
      const note = view() === 'chat' ? pipeline?.note() : null;
      headStatus(note?.text ?? '', note?.tone ?? '');
    }
    gateView = gate;
    hintText = gate.reason || `${isPipeline ? PIPELINE_HINT : HINT} ${shortcut('Enter')} starts.`;
    // the unit of the count follows the chat on screen
    drawComposer();
  }

  // ------------------------------------------------------------ replay
  async function show(runId) {
    if (runId === 'live') return back();
    const url = runEventsUrl(scope.get(), runId);
    if (!url) return;
    const mine = scope.gen();
    loading = runId;
    headStatus('Loading the earlier run...', 'busy');
    render();
    const { status, doc } = await getDoc(url);
    if (mine !== scope.gen() || loading !== runId) return;
    loading = null;
    const r = doc ? replayRun(doc, runId) : null;
    if (!r) {
      headStatus(doc ? 'The server sent no events for this run.' : replayError(status), 'error');
      render();
      return;
    }
    replay = { runId, state: r.state, run: runs.find((x) => x.runId === runId) ?? null };
    headStatus('');
    onReplay(replay);
    render();
    head.want('replay-back');
  }

  function back() {
    loading = null;
    if (!replay) {
      render();
      return;
    }
    replay = null;
    headStatus('');
    onReplay(null);
    render();
    head.want('run-picker');
  }

  head.on('picker', (runId) => show(runId));
  head.on('back', back);
  head.on('rename', () => {
    const s = scope.get();
    if (s?.chat && head.snapshot().name.rename) nav.rename('chat', s);
  });
  head.on('emptyAction', () => emptyAction?.());
  head.on('accounts', () => accounts?.open());

  // ------------------------------------------------------------ follow up
  function setProblem(next) {
    problem = next;
    drawComposer();
  }

  const started = () => {
    draft = '';
    setProblem(null);
    fSay(view() === 'chat' ? 'Run started.' : 'Run started. Its events appear below; the composer opens again once it has finished.');
    loadRuns();
    nav.refresh();
  };
  const pipelineChat = () => findChat(nav.doc(), scope.get())?.engine === 'pipeline';
  // Options: the drawer of the chat's engine, starting from what the composer holds
  const openOptions = (fix) => (pipelineChat()
    ? pipeline?.options({ task: draft, onStarted: started, problem: fix })
    : control.openRun({ request: draft, onStarted: started, ...(fix ? { problem: fix } : {}) }));
  async function submit() {
    if (submitting || gateView.disabled) return;
    const goal = draft.trim();
    const refuse = (text) => {
      invalid = true;
      fSay(text, 'error');
      wantComposer('text');
    };
    if (!goal) return refuse('Describe what the agents should do next.');
    const tooLong = pipelineChat() ? taskBytesError(goal) : '';
    if (tooLong) return refuse(tooLong);
    const mine = scope.gen();
    submitting = true;
    setProblem(null);
    fSay('Starting the run...', 'busy');
    render();
    const r = await (pipelineChat() ? pipeline.start(goal) : control.startFollowUp(goal));
    submitting = false;
    if (mine !== scope.gen()) return;
    if (r.ok) started();
    else if (r.options) {
      fSay(r.error, 'error');
      setProblem({ error: r.error, field: r.field, fields: r.fields });
    } else {
      if (r.field === 'request') invalid = true;
      fSay(r.error, 'error');
      wantComposer('text');
    }
    render();
    if (r.options && composerSnap.fix) wantComposer('fix');
    // a pipeline chat has no second composer to hand the focus to: the line that says the run started takes it
    else if (r.ok && pipelineChat() && composerSnap.textDisabled) wantComposer('status');
  }

  drawComposer();
  return {
    head,
    // the Follow up composer for its island
    composer: {
      snapshot: () => composerSnap,
      subscribe(fn) {
        composerListeners.add(fn);
        return () => composerListeners.delete(fn);
      },
      setText(v) {
        draft = v;
        invalid = false;
        drawComposer();
      },
      submit,
      options: () => openOptions(null),
      fix: () => openOptions(problem),
    },
    // projects mode: the header is shown
    activate() {
      active = true;
      render();
    },
    // another chat: forget the runs and any replay
    setScope() {
      replay = null;
      loading = null;
      runs = [];
      details.clear();
      version += 1;
      submitting = false;
      setProblem(null);
      headStatus('');
      draft = '';
      invalid = false;
      line = { text: '', tone: '' };
      drawComposer();
      render();
      loadRuns();
    },
    onEvent(event) {
      if (RUNS_ON.has(event.type)) loadRuns();
    },
    render,
    replaying: () => Boolean(replay),
    // the live run again, if an earlier one is on screen
    live: () => (replay || loading ? back() : undefined),
    runs: () => (runsGen === scope.gen() ? runs : []),
    details: () => [...details.values()].flat(),
    version: () => version,
    loadRun,
  };
}

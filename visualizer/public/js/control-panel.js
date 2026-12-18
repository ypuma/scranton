// Run control (docs/CONTROL.md): New run drawer, Stop run, the human-answer panel, the exit output
// of a run process that died, and notifications. Invisible unless GET /api/control says enabled.
import {
  CLIENT_HEADERS, CONTROL_HEADERS, DECISION_LABEL, CONFIRM_DECISIONS, FEEDBACK_MAX,
  parseControl, buildRunRequest, buildHitlRequest, responseError, answeredInState, sentOutcome, hitlPhase,
  hitlAnnouncement, hitlTitle, openPending, exitToShow, exitSettleLeft, exitKey, runInterrupted, documentTitle, humanWhere,
  errorField, modelErrorRoles, controlGates, clip, exitHint, runModeOf,
  buildWorkflow,
  roleIds, customNames, canReleaseOrphan, releaseOffered, stopOffered, recoveryText, recoveryTimes, startBlock, ownerKey, sameRequest,
} from './control.js';
import { trustKey, isTrusted, rememberTrust } from './trust.js';
import { formatClock, stripBidi } from './format.js';
import { scopedUrl, runStartError, buildFollowUp, buildTaskRun } from './scope.js';
import { createConfirmStore } from './confirm-store.js';
import { createRunFormStore } from './run-form-store.js';
import { createRunPanelsStore } from './run-panels-store.js';
import { createRunAlerts } from './run-alerts.js';
import { createTopbarStore } from './topbar-store.js';

const POLL_ALIVE_MS = 1000;
const POLL_IDLE_MS = 5000;
const DISMISS_KEY = 'scranton.exitDismissed';
const REFRESH_ON = new Set(['run_started', 'run_finished', 'hitl_request', 'hitl_response']);
const MOVED = 'Another chat is on screen now. Nothing was sent.';

const $ = (id) => document.getElementById(id);

export const store = {
  get(k) {
    try { return localStorage.getItem(k); } catch { return null; }
  },
  set(k, v) {
    try { localStorage.setItem(k, v); return true; } catch { return false; }
  },
};

export function postJson(url, body = {}, revision = null) {
  return sendJson('POST', url, body, revision);
}

// Every control mutation is JSON with the client header (the server answers 415 without the content type).
export async function sendJson(method, url, body = {}, revision = null) {
  const headers = revision ? { ...CONTROL_HEADERS, 'If-Match': '"' + revision + '"' } : CONTROL_HEADERS;
  let res;
  try {
    res = await fetch(url, { method, headers, body: JSON.stringify(body), cache: 'no-store' });
  } catch {
    return { ok: false, status: 0, error: 'The server did not answer. Is it still running?' };
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    // empty or non-JSON body
  }
  return res.ok ? { ok: true, status: res.status, data } : { ok: false, status: res.status, data, error: responseError(res.status, data) };
}

// url(suffix): where the chat on screen answers ('control', 'runs', 'hitl', 'stop'); null = no chat selected.
// workspace(): the project's folder when runs go to a project, which then fixes the workspace field.
// limits(): { running, maxConcurrentRuns } for the 429 text. onNewRun(): true when it handled New run itself.
// replaying(): an archived run is on screen, so New run waits until the live run is back.
// pipelineForm: the drawer's Pipeline part (pipeline-form-store.js); a target with startPipeline offers it.
// models: the drawer's model picker (model-picker-store.js).
// chatKey(): the chat on screen as trust.js names it; the no-sandbox acknowledgement is kept per chat.
// topbar: the top bar (topbar-store.js), whose run actions, Stop run, New run and bell this fills and answers.
export function createControlPanel({
  dashboard, pipeline, lanes, models, getState, onRender,
  url = (suffix) => scopedUrl(null, suffix), workspace = () => null, limits = () => null, onNewRun = () => false,
  replaying = () => false, pipelineForm = null, chatKey = () => null, topbar = createTopbarStore(),
}) {
  const e = {
    announcer: $('control-announcer'),
  };

  let control = parseControl(null);
  let mode = 'connecting';
  let fetched = false, unavailable = false;
  let pollTimer = 0;
  let inflight = null;
  let again = false;
  let sent = null;
  let sending = null;
  let submitting = false;
  let stopping = false, stopRetryAt = 0;
  let releasing = false;
  // what the last release could not check; shown until the next run or chat switch
  let releaseNote = '';
  let recoveryKey = '';
  // the orphan and its owner status: a heartbeat moving on is not news worth announcing
  let recoveryNews = '';
  let hitlKey = '';
  let phase = 'none';
  // where focus went when the answer panel hid; a follow-up request may take it back
  let parked = null;
  let shownExit = null;
  let settleTimer = 0;
  let dismissed = store.get(DISMISS_KEY);
  // the chat the New run drawer was opened for (null: it starts somewhere fixed, see runTarget)
  let runPin = null;
  // The shared question (confirm-store.js, drawn by the confirm island). Focus goes where the action said, unless
  // that is hidden by now, or back to the page when the dialog leaves it nowhere.
  const confirmStore = createConfirmStore({
    onClosed(target) {
      if (target && !target.hidden) target.focus();
      else if (document.activeElement === document.body || !document.activeElement) fallbackFocus().focus();
    },
  });
  const confirm = (question) => confirmStore.ask(question);
  // bumped on every scope change: an answer that left for another chat is dropped
  let gen = 0;
  // viewing an archived run: nothing on screen can be answered or stopped
  let readOnly = false;
  // the New run drawer starts somewhere else than the chat on screen (+ New chat): { title, start(body) }
  let runTarget = null;
  let drawerVersion = 0, followUpVersion = 0;
  function followUpGuard() {
    const operation = ++followUpVersion, version = drawerVersion;
    return () => version !== drawerVersion || operation !== followUpVersion;
  }
  let onStarted = null;
  // the target is the chat on screen (a pipeline chat's own drawer), not a chat made for the run
  let targetHere = false;

  const gates = () => controlGates({ control, mode, submitting, sending: Boolean(sending), stopping, releasing });

  // The team part of the drawer (run-form-store.js): the gate choice lasts across runs and reloads, like the model
  // choice; without one the drawer follows the server's configured workflow, else WORKFLOW_DEFAULT.
  // the answer, exit and recovery panels and the empty state's words (run-panels-store.js, drawn by islands)
  const panels = createRunPanelsStore();
  const runForm = createRunFormStore({ getControl: () => control, models, onClose: () => closeRun(),
    onRequest: (text) => { if (pipelineForm?.snapshot().choice) pipelineForm.setTask(text); } });
  let drawerEngine = pipelineForm?.snapshot().engine;
  pipelineForm?.subscribe?.(() => {
    const next = pipelineForm.snapshot().engine;
    if (drawerEngine === next) return;
    drawerEngine = next;
    if (runForm.isOpen()) runForm.clearError();
  });
  const say = (text) => { e.announcer.textContent = text; };
  const alerts = createRunAlerts({ topbar, store, say });

  // A request for the chat on screen, fixed before anything is awaited: once another chat is on screen it is stale
  // and must not be sent, because url() would already point at the other chat.
  function pin(suffix) {
    const at = gen;
    return { url: url(suffix), stale: () => at !== gen };
  }

  // ------------------------------------------------------------ polling
  function schedule(ms) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(refresh, ms);
  }

  function refresh() {
    const where = url('control');
    if (mode === 'demo' || !where) return Promise.resolve();
    // a poll already on the way may have left before the event that asked for this one
    if (inflight) {
      again = true;
      return inflight;
    }
    clearTimeout(pollTimer);
    const mine = gen;
    inflight = fetch(where, { cache: 'no-store', headers: CLIENT_HEADERS })
      .then(r => r.ok ? r.json().catch(() => undefined) : r.status === 404 ? { enabled: false } : undefined, () => undefined)
      .then((doc) => {
        if (mine !== gen) return undefined;
        inflight = null;
        fetched = true;
        // A failed check is not evidence that the previous run ended.
        if (unavailable && typeof doc?.enabled === 'boolean') recoveryStatus = '';
        unavailable = typeof doc?.enabled !== 'boolean';
        if (!unavailable) {
          const next = parseControl(doc);
          if (ownerKey(control.run ?? control.orphan) !== ownerKey(next.run ?? next.orphan)) {
            stopping = releasing = false;
            stopRetryAt = 0;
            recoveryStatus = '';
            if (next.run && control.run) sent = null;
          }
          if (stopRetryAt && Date.now() >= stopRetryAt) stopping = false;
          control = next;
          runForm.adopt(control);
        }
        render();
        if (again) {
          again = false;
          return refresh();
        }
        if (mode !== 'demo' && (control.enabled || unavailable)) schedule(control.run ? POLL_ALIVE_MS : POLL_IDLE_MS);
        return !unavailable;
      });
    return inflight;
  }

  function setMode(next) {
    const prev = mode;
    if (prev !== next) alerts.invalidate();
    mode = next;
    if (next === 'demo') {
      clearTimeout(pollTimer);
      render();
      return;
    }
    // a (re)connected stream may be a restarted server with or without --control
    if ((next === 'live' && prev !== 'live') || (next === 'connecting' && !fetched)) refresh();
  }

  // Another chat is on screen: forget everything about the previous one. Nothing on the server is stopped.
  function reset() {
    gen += 1;
    clearTimeout(pollTimer);
    clearTimeout(settleTimer);
    inflight = null;
    again = false;
    control = parseControl(null);
    fetched = unavailable = false;
    sent = sending = null;
    feedback = blankFeedback();
    stopRetryAt = 0;
    recoveryStatus = '';
    stopping = false;
    releasing = false;
    releaseNote = '';
    recoveryKey = '';
    recoveryNews = '';
    hitlKey = '';
    phase = 'none';
    shownExit = null;
    readOnly = false;
    // a question about the previous chat, or a drawer for it, has nothing left to act on
    confirmStore.dropScoped();
    if (runForm.isOpen() && (runPin || targetHere)) closeRun();
    render();
    if (mode !== 'demo') refresh();
  }

  function setReadOnly(next) {
    if (readOnly === next) return;
    alerts.invalidate();
    readOnly = next;
    if (readOnly) confirmStore.dropScoped();
    render();
  }

  // ------------------------------------------------------------ rendering
  function render() {
    const s = getState();
    const g = gates();
    const enabled = g.on;
    const live = enabled && !readOnly;
    topbar.set('actions', { shown: enabled });
    renderEmpty(enabled, s);
    renderButtons();
    renderHitl(live, s);
    renderExit(live, s);
    renderRecovery(readOnly ? { ...g, recovery: false } : g);
    const gone = live && runInterrupted(control, s);
    const where = humanWhere({ enabled, alive: g.alive, gone });
    dashboard.setHumanWhere(where);
    pipeline?.setHumanWhere(where);
    lanes?.setRunMode(runModeOf(control, s));
    const title = documentTitle({ enabled: live, pending: Boolean(openPending(control, s)), live: mode === 'live', hitl: Boolean(s?.hitl), gone });
    if (document.title !== title) document.title = title;
    onRender?.();
  }

  // The chat still has an owner this server did not start (or lost on a restart): no new run until it is resolved.
  // What it offers follows the owner status: stop a live run, release a gone one, both when nobody can tell,
  // and only a stop when an old server reports no owner.
  function renderRecovery(g) {
    if (g.alive || g.recovery) releaseNote = '';
    panels.set({ releaseNote: readOnly ? '' : releaseNote });
    if (!g.recovery) {
      if (panels.snapshot().recovery && inPanel('recovery')) park(fallbackFocus(true));
      panels.set({ recovery: null });
      recoveryKey = '';
      recoveryNews = '';
      return;
    }
    const o = control.orphan ?? {};
    const text = recoveryText(o);
    const times = recoveryTimes(o);
    const stop = stopOffered(o), release = releaseOffered(o);
    const focused = document.activeElement?.id;
    const move = focused === 'recovery-stop' && !stop || focused === 'recovery-release' && !release;
    panels.set({
      recovery: {
        title: text.title, meta: times.meta, detail: text.detail, error: o.recoveryError ?? '', times: times.times, status: recoveryStatus,
        owner: o.owner, runId: o.runId, host: o.host, mode: o.mode,
        stop: { shown: stop, disabled: !g.canStopOrphan, label: stopping ? 'Stop requested...' : 'Request stop' },
        release: { shown: release, disabled: !canReleaseOrphan(g, control, releasing), label: releasing ? 'Releasing...' : 'Release chat' },
      },
    });
    if (move) panels.want('recovery-title');
    const key = JSON.stringify([ownerKey(o), o.recoveryError, times]);
    if (key === recoveryKey) return;
    recoveryKey = key;
    const news = JSON.stringify([ownerKey(o), o.recoveryError]);
    if (news === recoveryNews) return;
    recoveryNews = news;
    say(`${text.title}${o.runId ? `: run ${o.runId}` : ''}. New runs are disabled.`);
  }

  // the recovery panel's status line, kept while the panel is drawn again
  let recoveryStatus = '';
  function setRecoveryStatus(text) {
    recoveryStatus = text;
    const r = panels.snapshot().recovery;
    if (r) panels.set({ recovery: { ...r, status: text } });
  }

  function renderEmpty(enabled, s) {
    // 'chat': the follow-up composer above says the same, so the page shows only one of them
    const kind = unavailable ? 'offline' : !fetched && mode !== 'demo' && url('control') ? 'checking'
      : enabled && !control.run && !gates().recovery && workspace() ? 'chat' : '';
    let words = { title: 'No run yet', detail: null };
    if (kind === 'offline') words = { title: 'Cannot reach Scranton', detail: 'Check the connection to see the current run.' };
    else if (kind === 'checking') words = { title: 'Checking for an active run', detail: null };
    else if (!enabled) words = { title: 'No run yet', detail: null };
    else if (control.run?.starting) words = { title: 'Starting the run', detail: 'Preparing the workspace' };
    else if (control.run && !s?.runId) words = { title: 'Starting the run', detail: `process ${control.run.pid ?? '?'} is up, waiting for its first event` };
    else if (gates().recovery) words = { title: 'Recovery required', detail: 'check the earlier run above' };
    else if (workspace()) words = { title: 'No run in this chat yet', detail: 'describe the goal above and start the first run' };
    panels.set({ empty: { enabled, kind, ...words } });
  }

  function renderButtons() {
    const g = gates();
    const alive = g.alive;
    const replay = replaying();
    topbar.set('newRun', {
      disabled: alive || g.recovery || replay,
      title: replay ? 'Showing an earlier run (read only) - go back to live to start a run'
        : alive ? `A run is in progress in this chat${workspace() ? '. For another run at the same time, start a new chat with + in the sidebar' : ''}`
          : g.recovery ? 'Recovery required - an earlier run still holds this chat' : 'Start a run',
    });
    if (!alive && document.activeElement?.id === 'stop-run') topbar.want('new-run');
    topbar.set('stop', {
      shown: alive && !readOnly, disabled: !g.canStop, label: stopping ? 'Stopping…' : stopRetryAt ? 'Retry stop' : 'Stop run',
      title: control.run?.starting ? 'Waiting for the run to start' : stopping ? 'Waiting for the run to exit' : 'Stop this run',
    });
    // a Start that cannot be pressed says why, beside it
    const why = startBlock({ control, mode, target: Boolean(runTarget), replaying: replay, submitting });
    runForm.setFoot({ block: why || '', submitDisabled: runTarget ? !g.on || submitting : !g.canStart || replay, submitting });
    alerts.render();
  }

  // where focus goes when a panel that held it goes away; skipRecovery: the recovery panel is the one going
  function fallbackFocus(skipRecovery = false) {
    if (!skipRecovery && panels.snapshot().recovery) return panels.target('recovery-check', 'recovery');
    return topbar.snapshot().stop.shown ? topbar.target('stop') : topbar.target('newRun');
  }
  const inPanel = (id) => Boolean(document.activeElement?.closest?.(`#${id}`));

  // ------------------------------------------------------------ the answer panel
  // the request on screen (title, meta, reason, decisions), the feedback form, and the status line under them
  let hitlView = null;
  const blankFeedback = () => ({ open: false, text: '', invalid: false });
  let feedback = blankFeedback();
  let hitlLine = { text: '', tone: '', again: false };
  function drawHitl() {
    panels.set({
      hitl: hitlView && { ...hitlView, key: hitlKey, disabled: Boolean(sending), feedback: { ...feedback, count: `${feedback.text.length} / ${FEEDBACK_MAX}` }, status: hitlLine },
    });
  }
  // unchanged text is not drawn again, so the live region does not repeat itself every poll
  function hitlStatus(text, tone = '', again = false) {
    hitlLine = { text, tone, again };
    drawHitl();
  }

  function renderHitl(enabled, s) {
    const pending = enabled ? openPending(control, s) : null;
    const decision = sent?.decision ?? '';
    const outcome = sentOutcome({ sent, pending, answered: answeredInState(s, sent), alive: Boolean(control.run) });
    if (outcome) sent = null;
    const next = enabled ? hitlPhase({ pending, sent }) : 'none';
    const prev = phase;
    phase = next;
    const key = next === 'answer' ? JSON.stringify([ownerKey(control.run), pending.runId, pending.requestSeq]) : '';
    const news = hitlAnnouncement({ prev, next, fresh: key !== hitlKey, pending, outcome, decision, result: s?.result ?? null });
    if (news) say(news.text);

    if (next === 'none') {
      sending = null;
      if (hitlView && inPanel('hitl')) park(fallbackFocus());
      hitlView = null;
      drawHitl();
      hitlKey = '';
      return;
    }

    if (next === 'answer') {
      // the cause arrives on the event stream, the question on the poll: either may come first
      const title = hitlTitle(pending, s);
      let focusTitle = false;
      if (key !== hitlKey) {
        hitlKey = key;
        hitlView = {
          title, meta: pending.milestoneId ? `milestone ${pending.milestoneId}` : 'run', reason: pending.reason || 'The orchestrator is waiting for a decision.',
          options: pending.options.map((d) => ({ decision: d, label: DECISION_LABEL[d] ?? d, primary: d === 'feedback' })), actions: true,
          // the feedback box is labelled like its button
          feedbackLabel: DECISION_LABEL.feedback,
        };
        feedback = blankFeedback();
        sending = null;
        hitlLine = { text: '', tone: '', again: false };
        const active = document.activeElement;
        // never pull focus away from something the human is using elsewhere
        focusTitle = Boolean(news?.focus) && (!active || active === document.body || inPanel('hitl') || active === parked);
      }
      hitlView = { ...hitlView, title, actions: true };
      drawHitl();
      if (focusTitle) panels.want('hitl-title');
      return;
    }

    hitlView = { ...(hitlView ?? { title: 'Human input required', meta: '', reason: '', options: [] }), actions: false };
    feedback = { ...feedback, open: false };
    const label = DECISION_LABEL[sent.decision] ?? sent.decision;
    if (next === 'sent') {
      hitlLine = { text: `Answer sent (${label}) - waiting for the orchestrator`, tone: 'busy', again: false };
    } else if (prev !== 'stale') {
      hitlLine = { text: `No reply ${Math.round((Date.now() - sent.at) / 1000)} s after sending (${label}). The orchestrator may have rejected it - see the event log.`, tone: 'error', again: true };
    }
    drawHitl();
  }

  function park(target) {
    target.focus();
    parked = target;
    target.addEventListener?.('blur', () => { if (parked === target) parked = null; }, { once: true });
  }

  function renderExit(enabled, s) {
    const le = enabled ? exitToShow(control, s, dismissed) : null;
    const left = enabled && !control.run && control.lastExit ? exitSettleLeft(control.lastExit) : 0;
    clearTimeout(settleTimer);
    if (left > 0) settleTimer = setTimeout(render, left + 50);
    if (!le && panels.snapshot().exit && inPanel('exit-panel')) fallbackFocus().focus();
    if (!le) return panels.set({ exit: null });
    shownExit = exitKey(le);
    panels.set({
      exit: {
        key: shownExit, title: le.signal ? `Run ended with ${le.signal}` : `Run process exited with code ${le.exitCode}`,
        signal: le.signal, stopRequested: le.stopRequested, code: le.exitCode,
        aside: [le.mode, formatClock(le.finishedAt), le.request && clip(le.request, 90)].filter(Boolean).join(' · '), asideTitle: le.request ?? '',
        hint: exitHint(le), tail: le.outputTail?.trim() ? le.outputTail : '',
      },
    });
  }

  // ------------------------------------------------------------ human answer
  // to: pin('hitl') and pending: the request it answers, both taken when the human chose (a confirm may sit between)
  async function sendDecision(decision, text, to = pinOwner('hitl', false), pending = control.pendingHuman) {
    if (to.stale()) return { error: MOVED };
    if (!to.same() || !gates().canAnswer || phase !== 'answer' || !sameRequest(pending, openPending(control, getState()))) {
      return { error: 'The question changed. Review the current request before answering.' };
    }
    const built = buildHitlRequest({ decision, feedback: text }, pending);
    if (built.error) return built;
    const ticket = {};
    sending = ticket;
    hitlStatus('Sending your answer…', 'busy');
    render();
    const r = await postJson(to.url, { ...built.body, runId: pending.runId, requestSeq: pending.requestSeq }, to.owner.revision);
    if (to.stale() || sending !== ticket) return {};
    sending = null;
    if (!r.ok) {
      hitlStatus(r.error, 'error');
      render();
      if (r.status === 409 || r.status === 412) refresh();
      return { error: r.error };
    }
    sent = { runId: pending.runId, requestSeq: pending.requestSeq, decision, at: Date.now() };
    feedback = blankFeedback();
    render();
    refresh();
    return { focus: panels.target('hitl-status', 'hitl') };
  }

  function decide(d) {
    if (!gates().canAnswer || readOnly || phase !== 'answer') return;
    const ms = control.pendingHuman?.milestoneId;
    if (d === 'feedback') return toggleFeedback();
    if (CONFIRM_DECISIONS.has(d)) {
      const to = pinOwner('hitl', false);
      const pending = control.pendingHuman;
      confirm(d === 'skip'
        ? { title: `Skip milestone${ms ? ` ${ms}` : ''}?`, detail: 'It is marked as skipped and the run moves on to the next milestone. The work so far stays in the workspace.', ok: 'Skip milestone', scoped: to, action: () => sendDecision('skip', undefined, to, pending) }
        : { title: 'Abort the run?', detail: 'The current milestone and the run finish as aborted. Nothing else is planned or tested.', ok: 'Abort run', scoped: to, action: () => sendDecision('abort', undefined, to, pending) });
      return;
    }
    sendDecision(d).then((r) => {
      if (r.focus) r.focus.focus();
    });
  }

  function toggleFeedback() {
    if (sending || readOnly || phase !== 'answer') return;
    const open = !feedback.open;
    feedback = { ...feedback, open, invalid: false };
    if (open && hitlLine.tone === 'error') hitlLine = { text: '', tone: '', again: false };
    drawHitl();
    if (open) panels.want('hitl-text');
  }

  function cancelFeedback() {
    if (sending) return;
    feedback = { ...feedback, open: false, invalid: false };
    hitlLine = { text: '', tone: '', again: false };
    drawHitl();
    panels.want('hitl-decision-feedback');
  }

  async function sendFeedback() {
    if (!gates().canAnswer || !feedback.open || readOnly || phase !== 'answer') return;
    const r = await sendDecision('feedback', feedback.text);
    if (r.focus) {
      r.focus.focus();
    } else if (r.error) {
      if (r.field === 'feedback') feedback = { ...feedback, invalid: true };
      hitlStatus(r.error, 'error');
      if (r.field === 'feedback') panels.want('hitl-text');
    }
  }

  panels.setActions({
    decide, toggleFeedback, cancelFeedback, sendFeedback,
    setFeedback(text) {
      if (sending || readOnly || phase !== 'answer') return;
      if (feedback.invalid) hitlLine = { text: '', tone: '', again: false };
      feedback = { ...feedback, text, invalid: false };
      drawHitl();
    },
    answerAgain() {
      sent = null;
      hitlKey = '';
      render();
      panels.want('hitl-first');
    },
    dismissExit() {
      dismissed = shownExit;
      store.set(DISMISS_KEY, dismissed ?? '');
      render();
    },
    checkRecovery, stopOrphan, release, retryControl: refresh,
  });

  // A confirmation can outlive a poll, a run or the entire chat. The
  // revision also guards against a handoff while the POST is in flight.
  function pinOwner(action, orphan) {
    const target = pin(action);
    const current = () => orphan ? control.orphan : control.run;
    const owner = current(), identity = ownerKey(owner);
    const same = () => !target.stale() && !readOnly && !replaying() && ownerKey(current()) === identity;
    return {
      ...target, owner, same,
      send: () => postJson(target.url, owner.runId ? { runId: owner.runId } : {}, owner.revision),
    };
  }

  const changedOwner = () => ({ error: 'The run changed. Check its current status before trying again.' });
  function stop(orphan) {
    const allowed = () => orphan ? gates().canStopOrphan : gates().canStop;
    if (readOnly || !allowed()) return;
    const to = pinOwner('stop', orphan);
    confirm({
      title: orphan ? `Request a stop of run ${to.owner.runId}?` : 'Stop the run?',
      detail: orphan ? recoveryText(to.owner).stopConfirm
        : 'Changes already saved in the project stay in place. If the run still has not exited after 15 seconds, Scranton will force it to stop.',
      ok: orphan ? 'Request stop' : 'Stop run',
      scoped: to,
      action: async () => {
        if (!to.same() || !allowed()) return changedOwner();
        const r = await to.send();
        if (!to.same()) return {};
        if (!r.ok) {
          refresh();
          return { error: r.error };
        }
        stopping = true;
        stopRetryAt = Date.now() + (orphan ? 5000 : 16000);
        if (orphan) setRecoveryStatus('Stop requested. Waiting for the other process to finish.');
        say('Stop requested');
        render();
        refresh();
        return { focus: orphan ? panels.target('recovery-check', 'recovery') : topbar.target('stop') };
      },
    });
  }
  topbar.on('stop', () => stop(false));
  function stopOrphan() { stop(true); }

  async function checkRecovery() {
    const at = pinOwner('control', true);
    setRecoveryStatus('Checking…');
    const checked = await refresh();
    if (!at.same()) return;
    setRecoveryStatus(checked ? 'Still held by the other run.' : 'Could not verify the run. Check the connection and try again.');
  }

  function release() {
    const allowed = () => canReleaseOrphan(gates(), control, releasing);
    if (readOnly || !allowed()) return;
    const to = pinOwner('release', true);
    confirm({
      title: 'Release this chat?',
      detail: recoveryText(to.owner).releaseConfirm,
      ok: 'Release chat',
      scoped: to,
      action: async () => {
        if (!to.same() || !allowed()) return changedOwner();
        releasing = true;
        render();
        const r = await to.send();
        if (to.stale()) return {};
        releasing = false;
        if (!r.ok) {
          render();
          refresh();
          return to.same() ? { error: r.error } : {};
        }
        const warnings = (Array.isArray(r.data?.warnings) ? r.data.warnings : []).filter(w => typeof w === 'string' && w.trim());
        await refresh();
        if (to.stale() || readOnly || control.run || control.orphan && !to.same()) return {};
        releaseNote = warnings.length ? `Chat released. ${warnings.map(w => clip(stripBidi(w), 300)).join(' ')}` : '';
        render();
        say(releaseNote || 'Chat released');
        return { focus: gates().recovery ? panels.target('recovery-check', 'recovery') : topbar.target('newRun') };
      },
    });
  }

  // ------------------------------------------------------------ new run
  const runError = (message, field, fields = []) => runForm.error(message, field, fields);

  // opts: { title, request, onStarted, target: { title, workspace, project, start(body) -> postJson result,
  //         startPipeline(body), cancel() }, engine: 'pipeline' for a pipeline chat (the target then has only
  //         startPipeline), task: the pipeline task to start from, problem: { error, field, fields } to show on
  //         the inputs it is about, taskRun: { host } for the task form of a task chat (the target then starts a task
  //         run: start(body) with the task run's body) }
  function openRun(opts = {}) {
    runTarget = opts.target ?? null;
    targetHere = Boolean(runTarget) && (opts.sameChat || opts.engine === 'pipeline');
    onStarted = opts.onStarted ?? null;
    if (!runTarget && (gates().alive || gates().recovery || replaying())) return;
    runPin = runTarget ? null : pin('runs');
    // no chat on screen to start the run in: the page starts one for it, a drawer without a route never opens
    if (runPin && !runPin.url) {
      runPin = null;
      if (!onNewRun()) say('Open a chat or start a new one first: a run belongs to a chat.');
      return;
    }
    drawerVersion++;
    runForm.open({ target: runTarget, workspace: workspace(), request: opts.request ?? '', chatKey: chatKey(), taskRun: opts.taskRun ?? null, sameChat: targetHere });
    renderButtons();
    models?.shown?.(true);
    models?.open();
    pipelineForm?.open({
      choice: Boolean(runTarget?.startPipeline), fixed: opts.engine === 'pipeline', project: runTarget?.project ?? null, task: opts.task ?? (opts.engine === 'pipeline' ? '' : runForm.values().request),
      trusted: targetHere && isTrusted(store, chatKey('pipeline')),
    });
    runForm.show();
    if (pipelineForm?.active()) pipelineForm.focus();
    if (!opts.problem) return;
    if (!pipelineForm?.active()) runError(opts.problem.error, opts.problem.field, opts.problem.fields);
    else if (!pipelineForm.markInvalid(opts.problem.field, opts.problem.error)) runError(opts.problem.error);
  }

  function closeRun() {
    if (!runForm.isOpen()) return;
    drawerVersion++;
    runForm.hide();
    models?.shown?.(false);
    pipelineForm?.close?.();
    // a chat created for a run that never started is not left behind; the target decides, also mid-submit
    runTarget?.cancel?.();
    runTarget = null;
    runPin = null;
    onStarted = null;
    renderButtons();
  }

  topbar.on('newRun', () => {
    if (onNewRun()) return;
    // a button that does nothing says why, for those who never see its tooltip
    if (topbar.snapshot().newRun.disabled) return say(topbar.snapshot().newRun.title);
    openRun();
  });

  // The execution choices as the drawer holds them; a follow-up starts with the same ones.
  const executionForm = () => runForm.executionForm();

  const startError = (r) => (r.status === 429 || r.status === 409 ? runStartError(r.status, r.data, limits()) : r.error);
  const errorFields = (message) => modelErrorRoles(message, roleIds(control)).map((role) => `models.${role}`);

  // All six launch paths share one lock. A lost response can mean a run
  // actually started, so release the UI and never retry it automatically.
  async function launch(send) {
    if (submitting) return { ok: false, error: 'A run is already starting.' };
    submitting = true;
    renderButtons();
    try { return await send(); }
    catch {
      return { ok: false, status: 0, error: 'Could not confirm the launch. Check the chat before starting again.' };
    } finally {
      submitting = false;
      renderButtons();
    }
  }

  async function submitRun() {
    const p = pipelineForm?.snapshot();
    if (!runForm.isOpen() || runForm.snapshot().foot.submitDisabled || p?.checking || p?.probeError || p?.unavailable) return;
    if (runForm.isTask()) return submitTask();
    if (pipelineForm?.active()) return submitPipeline();
    const target = runTarget;
    const to = runPin;
    const here = !target || targetHere ? chatKey() : null;
    if (target ? !gates().on || submitting : !gates().canStart || replaying() || !to?.url) return;
    if (to?.stale()) return runError(MOVED);
    runForm.clearError();
    const f = runForm.values();
    // the gates decide which roles need a model, so they are checked first
    const workflow = f.demo ? { gates: undefined } : buildWorkflow(runForm.workflowChoice(), runForm.gateOrder(), customNames(control));
    if (workflow.error) return runError(workflow.error, workflow.field);
    const picked = models?.selection({
      demo: f.demo, noPlan: f.noPlan, configured: control.models, gates: workflow.gates,
      names: customNames(control),
    }) ?? { models: {} };
    if (picked.error) return runError(picked.error, picked.field, picked.fields);
    const built = buildRunRequest({
      ...executionForm(),
      request: f.request, workspace: runForm.workspaceReadOnly() ? '' : f.workspace,
      demo: f.demo, scenario: f.scenario, delayMs: f.delay, models: picked.models,
    }, control);
    if (built.error) return runError(built.error, built.field);
    const version = drawerVersion;
    const r = await launch(() => target ? target.start(built.body) : postJson(to.url, built.body));
    // the chat the run started in keeps the acknowledgement (r.chat: the chat that was made for it)
    if (r.ok && built.body.trustedHost === true) rememberTrust(store, r.chat ? trustKey(r.chat, { engine: 'team' }) : here);
    // the drawer was closed meanwhile (a chat switch closes it too): whatever happened belongs to that chat
    if (version !== drawerVersion || !runForm.isOpen() || (to && to.stale())) {
      if (r.ok) say(`Run started, process ${r.data?.pid ?? '?'}`);
      return;
    }
    if (!r.ok) {
      runError(startError(r), r.status === 400 ? errorField(r.error, roleIds(control)) : null, r.status === 400 ? errorFields(r.error) : []);
      if (r.status === 409 && !target) refresh();
      return;
    }
    runForm.started();
    runTarget = null;
    const started = onStarted;
    closeRun();
    started?.();
    say(`Run started, process ${r.data?.pid ?? '?'}`);
    await refresh();
    fallbackFocus().focus();
  }

  // The task form always goes to a target: a task chat made for the run, or the task chat on screen. Only the fields a
  // task run takes are sent.
  async function submitTask() {
    const target = runTarget;
    if (!target?.start || !gates().on || submitting) return;
    runForm.syncTaskHost();
    runForm.clearError();
    const f = runForm.values();
    if (!f.request.trim()) return runError('Write the instruction for the Assistant.', 'request');
    const picked = models?.selection({ task: true }) ?? { models: {} };
    if (picked.error) return runError(picked.error, picked.field);
    const built = buildTaskRun({ request: f.request, model: picked.models.pam ?? null, permissions: f.permissions, host: f.host, trusted: f.trusted });
    if (built.error) return runError(built.error, built.field);
    const version = drawerVersion;
    const r = await launch(() => target.start(built.body));
    if (version !== drawerVersion || !runForm.isOpen()) {
      if (r.ok) say('Task started');
      return;
    }
    if (!r.ok) {
      runError(startError(r), r.status === 400 && /\binstruction|request\b/i.test(r.error ?? '') ? 'request' : null);
      return;
    }
    runForm.started();
    runTarget = null;
    const started = onStarted;
    closeRun();
    started?.(r);
    say('Task started');
    if (document.activeElement === document.body || !document.activeElement) fallbackFocus().focus();
  }

  // The follow-up composer of a task chat: the next run with the Assistant's stored model and the drawer's
  // permissions; host: the chat's choice to run on this computer (asked for when it was switched on).
  // -> { ok } | { error, field } | { error, field, options: true } (the fix is in the drawer)
  async function startTaskFollowUp(goal, { host = false } = {}) {
    const g = gates();
    if (!g.canStart) return { error: g.alive ? 'A run is already in progress in this chat.' : 'A run cannot be started here right now.' };
    const to = pin('runs');
    if (!to.url) return { error: 'A run cannot be started here right now.' };
    // the permissions the drawer would start with: the human's last pick, else the server's default
    runForm.fillExecution(chatKey());
    const changed = followUpGuard();
    await models?.open();
    if (to.stale()) return { error: MOVED };
    if (changed()) return { error: 'Run options changed. Review them before sending again.' };
    const picked = models?.selection({ task: true }) ?? { models: {} };
    if (picked.error) return { error: picked.error, field: picked.field, options: true };
    const built = buildTaskRun({ request: goal, model: picked.models.pam ?? null, permissions: runForm.values().permissions, host, trusted: host });
    if (built.error) return built.field === 'request' ? built : { ...built, options: true };
    const r = await launch(() => postJson(to.url, built.body));
    if (to.stale()) return r.ok ? { ok: true } : { error: startError(r) };
    if (!r.ok) {
      if (r.status === 409) refresh();
      return { error: startError(r), field: null };
    }
    say(`Follow-up started, process ${r.data?.pid ?? '?'}`);
    await refresh();
    return { ok: true };
  }

  // Pipeline runs always go to a target: a new chat made for it, or the pipeline chat on screen.
  async function submitPipeline() {
    const target = runTarget;
    const here = targetHere ? chatKey('pipeline') : null;
    if (!target?.startPipeline || !gates().on || submitting) return;
    runForm.clearError();
    const built = pipelineForm.build();
    if (built.error) {
      if (!pipelineForm.markInvalid(built.field, built.error)) runError(built.error);
      return;
    }
    const version = drawerVersion;
    const r = await launch(() => target.startPipeline(built.body));
    if (r.ok && built.body?.sandbox?.trustHost === true) rememberTrust(store, r.chat ? trustKey(r.chat, { engine: 'pipeline' }) : here);
    if (version !== drawerVersion || !runForm.isOpen()) {
      if (r.ok) say('Pipeline run started');
      return;
    }
    if (!r.ok) {
      // a 400 about one setup or check row is shown at that row, a 409 about the sandbox in the sandbox section
      const shown = (r.status === 400 && pipelineForm.markInvalid(pipelineForm.errorField(r.error), r.error, { fromServer: true })) || pipelineForm.sandboxRefused?.(r);
      if (!shown) runError(startError(r));
      return;
    }
    if (pipelineForm.snapshot().choice) runForm.started();
    pipelineForm.started();
    runTarget = null;
    const started = onStarted;
    closeRun();
    started?.(r);
    say('Pipeline run started');
    if (document.activeElement === document.body || !document.activeElement) fallbackFocus().focus();
  }

  // The Chat composer of a pipeline chat: the next run with the Pipeline form's choices as a freshly opened form
  // has them (the detected checks, the stored models, the sandbox the probe allows), never a demo.
  // target: { project, startPipeline(body) }.
  // -> { ok, status, data } | { error, field: 'request' } | { error, field, options } (the fix is in the drawer)
  async function startPipelineFollowUp(task, target) {
    if (!pipelineForm || !target?.startPipeline || !gates().on || submitting) return { error: 'A run cannot be started here right now.' };
    const to = pin('control');
    const here = chatKey('pipeline');
    const changed = followUpGuard();
    await pipelineForm.open({ fixed: true, project: target.project ?? null, trusted: isTrusted(store, here), shown: runForm.isOpen() });
    if (to.stale()) return { error: MOVED };
    if (changed()) return { error: 'Run options changed. Review them before sending again.' };
    const built = pipelineForm.build({ task, demo: false });
    if (built.error) return built.field === 'task' ? { error: built.error, field: 'request' } : { error: built.error, field: built.field ?? null, options: true };
    const r = await launch(() => target.startPipeline(built.body));
    if (r.ok && built.body?.sandbox?.trustHost === true) rememberTrust(store, here);
    if (!r.ok) {
      const field = r.status === 400 ? pipelineForm.errorField(r.error) : null;
      if (field === 'task') return { error: startError(r), field: 'request' };
      // what the form can fix: a field the server named, or a sandbox it refused
      return { error: startError(r), field, options: Boolean(field) || (r.status === 409 && /\bimage\b|docker/i.test(r.error ?? '')) };
    }
    say('Pipeline run started');
    return r;
  }

  // The follow-up composer: a new run in the chat on screen with the drawer's execution and model choices.
  // -> { ok } | { error, field } | { error, field, fields, options } (the fix is in the drawer: openRun({ problem }))
  async function startFollowUp(goal) {
    const g = gates();
    if (!g.canStart) return { error: g.alive ? 'A run is already in progress in this chat.' : 'A run cannot be started here right now.' };
    const to = pin('runs');
    if (!to.url) return { error: 'A run cannot be started here right now.' };
    const here = chatKey();
    runForm.fillExecution(here);
    const changed = followUpGuard();
    await models?.open();
    if (to.stale()) return { error: MOVED };
    if (changed()) return { error: 'Run options changed. Review them before sending again.' };
    const execution = executionForm();
    const workflow = buildWorkflow(execution.workflow, runForm.gateOrder(), customNames(control));
    if (workflow.error) return { error: workflow.error, field: workflow.field, fields: [], options: true };
    // a follow-up runs in the chat on screen, the workspace defaults.models describe
    const picked = models?.selection({
      demo: false, noPlan: execution.noPlan, configured: control.models, gates: workflow.gates,
      names: customNames(control),
    }) ?? { models: {} };
    const built = picked.error ? picked : buildFollowUp({ goal, models: picked.models, execution }, control);
    if (built.error) {
      if (built.field === 'request') return built;
      return { error: built.error, field: built.field ?? null, fields: built.fields ?? [], options: true };
    }
    const r = await launch(() => postJson(to.url, built.body));
    if (r.ok && built.body.trustedHost === true) rememberTrust(store, here);
    if (to.stale()) return r.ok ? { ok: true } : { error: startError(r) };
    if (!r.ok) {
      if (r.status === 409) refresh();
      const field = r.status === 400 ? errorField(r.error, roleIds(control)) : null;
      if (field && field !== 'request') return { error: startError(r), field, fields: errorFields(r.error), options: true };
      return { error: startError(r), field: field === 'request' ? 'request' : null };
    }
    say(`Follow-up started, process ${r.data?.pid ?? '?'}`);
    await refresh();
    return { ok: true };
  }

  // Events and the private approvals poll have independent lifetimes. Recheck the
  // selected chat and its run after the desktop permission check as well.
  function liveRun(id) {
    if (!id || !fetched || readOnly || mode !== 'live' || !gates().on) return false;
    const state = getState();
    return state?.runId === id && !state.execution?.simulated && runModeOf(control, state) !== 'demo';
  }

  function onToolApproval(pending) {
    const mine = gen;
    const id = control.run?.runId;
    alerts.review('tool', () => gen === mine && control.run?.runId === id && !stopping && liveRun(id) && pending(id));
  }

  // Called for every event the reducer applied.
  function onEvent(event, { instant }) {
    if (!fetched || mode === 'demo') return;
    if (REFRESH_ON.has(event.type) && control.enabled) refresh();
    if (event.type !== 'hitl_request' && event.type !== 'run_finished') return;
    if (!liveRun(event.runId)) return;
    const mine = gen;
    const question = event.type === 'hitl_request' ? getState().hitl : null;
    alerts.event(event, { live: true, instant }, () => gen === mine && liveRun(event.runId)
      && (event.type === 'run_finished' || (question && getState().hitl === question)));
  }

  // gone: the run on screen lost its process without a run_finished (see runInterrupted)
  function snapshot() {
    const g = gates();
    return { control, mode, gates: g, gone: g.on && runInterrupted(control, getState()) };
  }

  return {
    render, setMode, onEvent, onToolApproval, onReview: alerts.review, refresh, snapshot, confirm, confirmStore, reset, setReadOnly, openRun, startFollowUp, startPipelineFollowUp, startTaskFollowUp,
    runForm, submitRun, closeRun, panels, topbar,
  };
}

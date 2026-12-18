// The main area of a pipeline chat (.enma/pipeline-contract.md section 10): run line, phase stepper, and the
// Plan, Checks, Review, Changes, Result and Activity sections, each only once it has something to show. A store:
// the polling, the decisions and what the sections say; the island (visualizer/src/pipeline/) draws them, and
// every text there is text (plans, diffs, reports and events quote the repository and the models).
import { diffOf } from './diff.js';
import { CLIENT_HEADERS, NOTIFY_MAX_AGE_MS } from './control.js';
import { postJson } from './control-panel.js';
import {
  parseRunList, parseRunDoc, parseReply, phaseOfNode, mergeEvents, runChoices, pickRun, runLine, stepper, lastWorkNode, announcement,
  canCancel, canResume, createPoller, buildDecision, reportLimitations, pipelineUrl,
  runUrl, launchText, TERMINAL, RUN_STATUS, RUN_ID_RE, laneRows, evidenceView, activityEvents, CHAT_EVENTS_KEPT,
} from './pipeline-model.js';
import { pipelineChatEvent } from './chat-adapter-pipeline.js';
import { parseUsage, parseLive, foldCalls } from './activity-model.js';
import { detailError } from './scope.js';
import { statusTone } from './status-tone.js';

const FRESH_MS = 15000;
const MOVED = 'Another chat is on screen now. Nothing was sent.';
// an earlier run opened in the Chat view is read page by page, up to this many pages
const EARLIER_PAGES_MAX = 200;
// a diff or a report shows this many lines until it is opened; the page scrolls it, not a box of its own
export const OUTPUT_LINES = 24;
export const REPORT_WRAP = 100;

async function getDoc(url) {
  try {
    const r = await fetch(url, { cache: 'no-store', headers: CLIENT_HEADERS });
    return { status: r.status, doc: r.ok ? await r.json().catch(() => null) : null };
  } catch {
    return { status: 0, doc: null };
  }
}

// confirm(opts): the shared confirm dialog. openRun(target, onStarted, { task, problem }): the New run drawer for
// this chat's next run. onUpdate({ history }): what chat() returns may have changed; history: it is a run as the
// page found it, not news. timers: setTimeout/clearTimeout (tests pass fakes).
export function createPipelineView({ confirm, openRun, onChange, onUpdate, onReview, timers = globalThis } = {}) {
  const listeners = new Set();
  // msg: the message line; announce: the polite line; focus: where the focus goes once drawn ('pv-msg', a gate's
  // title or status, a section heading); snap: what the island draws
  let msg = { text: '', tone: '' };
  let announceText = '';
  let focus = { to: null, gate: null, seq: 0 };
  let snap = { shown: false };
  const notify = () => { for (const fn of listeners) fn(); };
  const focusOn = (target) => { focus = { to: null, gate: null, ...target, seq: focus.seq + 1 }; };
  let scope = null;
  let historyOnly = false;
  let shownAt = 0;
  let workspace = '';
  let gen = 0;
  let list = null;
  let listError = '';
  // the run the human picked in the selector; null follows the active (or newest) run
  let picked = null;
  let run = null;
  let runError = '';
  // name -> { key, content, truncated, error, loading }
  let artifacts = new Map();
  // a gate decision on its way or sent: { gate, digest, decision, error }
  let deciding = null;
  // what this page last asked the engine for ('decision' | 'resume' | 'cancel'), for the text of a failed call
  let action = '';
  // loads are numbered; one that began before the last action was answered still describes the call before it
  let loadSeq = 0;
  let actionAt = 0;
  // the checks whose output the human opened, and the long outputs (diff, report) shown in full
  let openTails = new Set();
  let openFolds = new Set();
  let comment = '';
  let busy = '';
  // the message line shows a loading or load error text render() put there, not the answer to an action
  let autoShown = false;
  let announced = '';
  // What the Chat view reads (chat()): earlier runs whose documents it opened, a counter that moves whenever any
  // of it may have changed, and the run this page started, whose first events are news rather than history.
  const details = new Map();
  let version = 0;
  let startedHere = null;

  const poller = createPoller({ load, timers });
  // a run this page just started: shown once the chat lists it, and no older run is shown meanwhile
  let expected = null;
  const currentId = () => (expected && !list?.runs.some((r) => r.runId === expected) ? null : pickRun(list, picked));
  // the next run may start once nothing in this chat is still going
  const canStart = () => Boolean(list) && !list.active && !run?.live && !canCancel(run?.status);

  function say(text, tone = '') {
    autoShown = false;
    msg = { text, tone };
  }

  // ------------------------------------------------------------ data
  async function loadList() {
    const mine = gen;
    const { status, doc } = await getDoc(pipelineUrl(scope));
    if (mine !== gen) return false;
    const parsed = parseRunList(doc);
    if (!parsed) {
      listError = status === 0 ? 'The server did not answer. Retrying...' : `The pipeline runs could not be loaded (HTTP ${status}).`;
      return false;
    }
    listError = '';
    list = parsed;
    return true;
  }

  // Only announce a transition we observed in this run. Opening a chat or an
  // earlier run with an outstanding decision should never send an OS alert.
  function reviewAlert(previous, id, mine) {
    if (!onReview || previous?.runId !== id || previous.status !== 'running' || previous.simulated) return;
    const gate = run?.status?.pending;
    if (!gate) return;
    const current = () => {
      const s = run?.status;
      return mine === gen && !historyOnly && !picked && !listError && currentId() === id
        && s?.runId === id && s.status === 'awaiting_approval' && !s.simulated && !deciding && !busy
        && !list.runs.find(r => r.runId === id)?.simulated
        && s.pending?.gate === gate.gate && s.pending.digest === gate.digest
        && Math.abs(Date.now() - Date.parse(s.updatedAt)) <= NOTIFY_MAX_AGE_MS;
    };
    if (current()) onReview(gate.gate, current);
  }

  async function load() {
    const mine = gen;
    const seq = ++loadSeq;
    const previous = run?.status;
    const prevStatus = previous?.status ?? null;
    if (!list || !run?.status || TERMINAL.has(prevStatus) || !currentId()) await loadList();
    if (mine !== gen) return null;
    if (expected && list?.runs.some((r) => r.runId === expected)) expected = null;
    const id = currentId();
    if (!id) {
      run = null;
      render();
      // a run started a moment ago may not be listed yet
      return { live: Date.now() - shownAt < FRESH_MS, status: null };
    }
    if (run && run.runId !== id) {
      // the run that was on screen is an earlier one now; the Chat view opens it without asking again
      if (run.status && run.settled) details.set(run.runId, { runId: run.runId, status: run.status, events: run.chat, plan: run.plan, review: run.review });
      resetRun();
    }
    const after = run?.lastSeq ?? 0;
    const { status, doc } = await getDoc(`${runUrl(scope, id)}?after=${after}`);
    if (mine !== gen || currentId() !== id) return null;
    if (status === 404) {
      // asking again finds nothing either; picking another run or starting one polls again
      resetRun();
      runError = 'This run was not found in the chat. It may have been removed.';
      poller.stop();
      render();
      return null;
    }
    const parsed = parseRunDoc(doc);
    if (!parsed) {
      runError = status === 0 ? 'The server did not answer. Retrying...' : `The run could not be loaded (HTTP ${status}).`;
      render();
      return run ? { live: false, status: run.status?.status ?? null } : null;
    }
    runError = '';
    const fresh = seq > actionAt;
    const changedPlan = parsed.status?.pending?.gate === 'plan' && parsed.status.pending.digest !== run?.status?.pending?.digest;
    if (changedPlan) comment = '';
    if (parsed.status?.pending?.digest !== run?.status?.pending?.digest) openFolds.delete('diff');
    run = {
      runId: id, status: parsed.status, live: parsed.live,
      cancelling: fresh ? parsed.cancelling : run?.cancelling,
      cancelError: fresh ? parsed.cancelError : run?.cancelError,
      launchError: fresh ? parsed.launchError : run?.launchError ?? null,
      events: mergeEvents(run?.events ?? [], parsed.events),
      chat: mergeEvents(run?.chat ?? [], parsed.events.filter(pipelineChatEvent), CHAT_EVENTS_KEPT),
      settled: run?.settled ?? id === startedHere,
      lastSeq: parsed.lastSeq ?? run?.lastSeq ?? 0,
      plan: parsed.plan ?? (parsed.status?.pending?.gate === 'plan' || parsed.planError ? null : run?.plan ?? null),
      planError: parsed.planError, planMasked: parsed.planMasked,
      review: parsed.review ?? run?.review ?? null, stderrTail: parsed.stderrTail,
      // what the live panels read (activity-model.js). calls: the llm_call events folded as they come, for a server
      // that sends no usage; they are kept apart from `events`, which drops its oldest.
      stepsDone: parsed.stepsDone, stepsDoneExact: parsed.stepsDoneExact, usage: parseUsage(parsed.usage),
      calls: parsed.usage ? null : foldCalls(run?.calls ?? null, parsed.events.filter((x) => x.seq > (run?.lastSeq ?? 0))),
      liveText: parseLive(parsed.liveText), liveAt: Date.now(),
    };
    if (deciding && !deciding.error) {
      // taken up once the gate it answered is gone; failed once the engine call ended and the gate still waits
      if (run.status?.pending?.digest !== deciding.digest) deciding = null;
      else if (fresh && (!run.live || run.launchError)) deciding = null;
    }
    const nextStatus = parsed.status?.status ?? null;
    if (prevStatus !== nextStatus) {
      if (prevStatus && msg.tone === 'busy') say('');
      await loadList();
      if (mine !== gen) return null;
      onChange?.();
    }
    if (parsed.status) fetchArtifacts(mine);
    render();
    if (fresh) reviewAlert(previous, id, mine);
    // A byte-limited page can be short. Never spin on a non-advancing cursor.
    if (parsed.hasMore && parsed.lastSeq > after) poller.now();
    else run.settled = true;
    return { live: run.live, status: nextStatus };
  }

  // An earlier run for the Chat view: its document, page by page. Kept until another chat is on screen.
  // -> { ok: true } | { error }
  async function loadRun(runId) {
    if (details.has(runId)) return { ok: true };
    const base = runUrl(scope, runId);
    if (!base) return { error: detailError(404) };
    const mine = gen;
    let doc = null;
    let events = [];
    let after = 0;
    for (let page = 0; page < EARLIER_PAGES_MAX; page += 1) {
      const r = await getDoc(`${base}?after=${after}`);
      if (mine !== gen) return { error: detailError(404) };
      const parsed = parseRunDoc(r.doc);
      if (!parsed) return { error: detailError(r.status) };
      doc = parsed;
      events = mergeEvents(events, parsed.events.filter(pipelineChatEvent), CHAT_EVENTS_KEPT);
      const next = parsed.lastSeq ?? after;
      if (!parsed.hasMore || next <= after) break;
      after = next;
    }
    details.set(runId, { runId, status: doc.status, events, plan: doc.plan, review: doc.review });
    version += 1;
    onUpdate?.({ history: true });
    return { ok: true };
  }

  function resetRun() {
    run = null;
    runError = '';
    artifacts = new Map();
    deciding = null;
    action = '';
    comment = '';
    openTails = new Set();
    openFolds = new Set();
  }

  // An action was sent (answered: false) or answered (true). Until it is answered no load result may report
  // the failure of the call before it.
  function acted(what, answered) {
    action = what;
    actionAt = answered ? loadSeq : Infinity;
    if (!answered && run) run.launchError = null;
  }

  function wake() {
    if (poller.running()) poller.now();
    else poller.start();
  }

  // which artifact the screen needs, keyed so a new diff (another gate digest) is fetched again
  function wanted(s) {
    const out = [];
    // a failed or cancelled run names its partial diff under the same name (section 15 g)
    const changed = s.pending?.gate === 'delivery' || s.artifacts.diff;
    if (changed) out.push(['diff', s.pending?.gate === 'delivery' ? s.pending.digest : s.delivery?.diffSha256 ?? s.status]);
    if (TERMINAL.has(s.status) && s.artifacts.reportMd) out.push(['report', s.updatedAt ?? '']);
    if (TERMINAL.has(s.status) && s.artifacts.reportJson) out.push(['report-json', s.updatedAt ?? '']);
    return out;
  }

  function fetchArtifacts(mine) {
    const id = run.runId;
    const at = run.status.updatedAt;
    const requests = wanted(run.status);
    for (const name of artifacts.keys()) if (!requests.some(([key]) => key === name)) artifacts.delete(name);
    for (const [name, key] of requests) {
      const have = artifacts.get(name);
      // a failed one is asked for again only once the run changed
      if (have && have.key === key && (!have.error || have.failedAt === at)) continue;
      // A new gate is a distinct revision. Never show or accept a late response for the old one.
      const atDelivery = name === 'diff' && run.status.pending?.gate === 'delivery';
      const keepReport = name === 'report' && have?.content;
      const request = { key, loading: true, content: keepReport ? have.content : '', truncated: keepReport ? have.truncated : false, error: '' };
      artifacts.set(name, request);
      getDoc(runUrl(scope, id, `artifacts/${name}`)).then(({ status, doc }) => {
        if (mine !== gen || run?.runId !== id || artifacts.get(name) !== request) return;
        const stale = name === 'diff' && (status === 409 || doc && (atDelivery ? doc.gateDigest !== key : Boolean(doc.gateDigest)));
        const ok = !stale && doc && typeof doc.content === 'string';
        artifacts.set(name, {
          key, loading: false, verified: Boolean(atDelivery && ok), masked: ok && doc.masked === true,
          stale: Boolean(stale), content: ok ? doc.content : '', truncated: ok && doc.truncated === true,
          error: ok ? '' : stale ? 'The patch changed. Refresh to see the current version.' : `It could not be loaded (HTTP ${status}).`, failedAt: ok ? null : at,
        });
        render();
      });
    }
  }

  function retryChanges() {
    if (!run?.status || !artifacts.get('diff')?.error) return;
    artifacts.delete('diff');
    fetchArtifacts(gen);
    render();
    wake();
  }

  // ------------------------------------------------------------ actions
  function pinned() {
    const at = gen;
    const where = scope;
    return { where, stale: () => at !== gen };
  }

  function canApprove(gate) {
    if (!gate) return false;
    if (gate.gate === 'plan') return Boolean(run?.plan?.steps.length && !run.planError);
    const diff = artifacts.get('diff');
    return Boolean(diff?.verified && diff.key === gate.digest);
  }

  async function decide(gate, decision, shown) {
    const s = run?.status;
    if (run?.cancelling || run?.cancelError || busy || deciding && !deciding.error) return;
    if (shown && (shown.runId !== run?.runId || shown.digest !== s?.pending?.digest || s?.pending?.gate !== gate)) {
      say('The review changed. Nothing was sent. Check the current version before deciding.', 'error');
      render();
      wake();
      return;
    }
    if (decision === 'approve' && s?.pending?.gate === gate && !canApprove(s.pending)) return;
    const b = buildDecision({ gate, decision, comment: gate === 'plan' ? comment : '' }, s?.pending);
    if (b.error) {
      deciding = { gate, digest: s?.pending?.digest ?? '', decision, error: b.error };
      render();
      return;
    }
    const to = pinned();
    const id = run.runId;
    deciding = { gate, digest: b.body.digest, decision, error: '' };
    acted('decision', false);
    // the pressed button is disabled while the decision is on its way: its status line says so, and takes the focus
    focusOn({ gate, to: 'status' });
    render();
    const r = await postJson(runUrl(to.where, id, 'decision'), b.body);
    if (to.stale() || run?.runId !== id) return;
    acted('decision', true);
    if (!r.ok) {
      deciding = { ...deciding, error: r.error };
      render();
      if (r.status === 409) poller.now();
      return;
    }
    poller.now();
  }

  async function control(what) {
    const to = pinned();
    const id = run?.runId;
    if (!id) return { error: 'No run selected.' };
    busy = what;
    acted(what, false);
    render();
    const r = await postJson(runUrl(to.where, id, what), {});
    if (to.stale()) return {};
    acted(what, true);
    busy = '';
    if (!r.ok) {
      say(r.error, 'error');
      render();
      poller.now();
      return { error: r.error };
    }
    if (what === 'cancel' && run?.runId === id && canCancel(run.status)) {
      run.cancelling = true;
      run.cancelError = null;
      run.status = { ...run.status, pending: null };
    }
    say(what === 'cancel' ? 'Cancellation requested.' : 'Resuming the run...', 'busy');
    poller.now();
    focusOn({ to: 'pv-msg' });
    render();
    return { focus: { focus: () => {} } };
  }

  function cancel() {
    if (!canCancel(run?.status) || run.cancelling || busy) return;
    const to = pinned();
    confirm?.({
      title: run.cancelError ? 'Retry cancellation?' : 'Cancel this pipeline run?',
      detail: run.cancelError ? 'Ask the engine to finish stopping this run and cleaning up its workspace.' : 'The engine stops at the next safe point. Changes already applied to the project stay in place.',
      ok: run.cancelError ? 'Retry cancellation' : 'Cancel run',
      scoped: to,
      action: () => (to.stale() ? { error: MOVED } : control('cancel')),
    });
  }
  function resume() {
    if (canResume(run?.status) && !busy && !run.cancelling && !run.cancelError) control('resume');
  }
  // the run selector: the newest run is the live one, and picking it follows whatever runs next
  function pick(v) {
    picked = v === list?.runs.at(-1)?.runId ? null : v;
    resetRun();
    say('');
    render();
    wake();
  }

  // Where the next run of the chat on screen is posted, and what the page does once the server took it.
  function nextRun() {
    const to = pinned();
    return {
      target: {
        title: 'New pipeline run',
        workspace: workspace || null,
        project: to.where.project,
        startPipeline: (body) => postJson(pipelineUrl(to.where, 'runs'), body),
      },
      started(r) {
        if (to.stale()) return;
        shownAt = Date.now();
        picked = null;
        expected = RUN_ID_RE.test(r?.data?.runId ?? '') ? r.data.runId : null;
        startedHere = expected;
        resetRun();
        say('');
        wake();
      },
    };
  }

  // task: what the Chat composer holds, for the drawer's task field. problem: what the drawer has to fix first.
  // onStarted: told as well once the run is taken.
  function startRun({ task = '', problem = null, onStarted = null } = {}) {
    if (!scope) return;
    if (!canStart()) {
      say(list ? 'A run of this chat is still going. Cancel it or wait until it has finished, then start the next one.' : 'The runs of this chat are still loading.', 'error');
      focusOn({ to: 'pv-msg' });
      render();
      return;
    }
    const next = nextRun();
    openRun?.(next.target, (r) => {
      next.started(r);
      onStarted?.(r);
    }, { task, problem });
  }

  // The last engine call ended without a new status.
  const launchFailed = () => (run?.launchError && !run.live ? launchText(run.launchError, { started: Boolean(run.status), action }) : '');

  // What the Chat view says in place of the message line it does not show: what went wrong, and a run on its way.
  function note() {
    const { tone, text } = msg;
    if (!text || !(tone === 'error' || tone === 'critical' || expected || run?.cancelling)) return null;
    return { text, tone: tone === 'critical' ? 'error' : tone };
  }

  // The run that is still going, for the composer: its status, or true for one that was just started.
  function active() {
    if (expected) return true;
    const id = list?.active ?? null;
    if (id) return list.runs.find((r) => r.runId === id)?.status ?? true;
    return canCancel(run?.status) ? run.status.status : null;
  }

  // ------------------------------------------------------------ rendering
  // What the island draws. Each section: [name, what it shows]; the island lays them out.
  function render() {
    if (!scope) return;
    version += 1;
    const s = run?.status ?? null;
    const line = runLine(s);
    const none = list && !list.runs.length && !expected;
    // the last engine call ended without a new status: said in the run line, inverted, instead of waiting
    const failed = run?.cancelError ? run.cancelError.message.slice(0, 600) : run?.cancelling ? '' : launchFailed();
    if (run?.cancelling || run?.cancelError) line.label = run.cancelling ? 'Cancelling' : 'Cancellation failed';
    const auto = listError && !list ? [listError, 'error'] : runError ? [runError, 'error']
      : failed ? [failed, 'critical'] : run?.cancelling ? ['Cancellation requested. Waiting for the engine to finish.', 'busy'] : expected ? ['Starting the run...', 'busy']
        : !list || (currentId() && !run) ? ['Loading the pipeline run...', 'busy'] : null;
    if (auto) {
      say(...auto);
      autoShown = true;
    } else if (autoShown) {
      say('');
      autoShown = false;
    }
    const news = failed || (run?.cancelling ? 'Cancelling the run' : announcement(s));
    if (news !== announced) {
      // the first look at a run is not news; changes after it are, and so is a failed engine call
      if ((announced || failed) && news) announceText = news;
      announced = news;
    }
    snap = {
      shown: true, version, line, tone: statusTone(RUN_STATUS[line.status]?.chat ?? line.status), status: Boolean(s),
      choices: runChoices(list?.runs ?? []), current: currentId() ?? '',
      task: s?.task || list?.runs.find(r => r.runId === currentId())?.task || '',
      phases: new Set((run?.events ?? []).map(ev => phaseOfNode(ev.node)).filter(Boolean)),
      source: s?.sourceDir, sandbox: s?.sandbox, deliveryMode: s?.deliveryMode,
      started: s?.createdAt, ended: s && TERMINAL.has(s.status) ? s.updatedAt : null,
      cancel: { shown: canCancel(s), busy: Boolean(busy || run?.cancelling), label: busy === 'cancel' || run?.cancelling ? 'Cancelling...' : run?.cancelError ? 'Retry cancellation' : 'Cancel run' },
      resume: { shown: canResume(s) && !run?.cancelError && !run?.cancelling, busy: Boolean(busy), label: busy === 'resume' ? 'Resuming...' : 'Resume' },
      empty: Boolean(none), msg, announce: announceText,
      steps: s ? stepper(s, lastWorkNode(run.events)) : null,
      ...sections(s), deciding, comment, decisionBlocked: Boolean(busy || run?.cancelling || run?.cancelError), openTails: new Set(openTails), openFolds: new Set(openFolds), focus,
    };
    notify();
    onUpdate?.({ history: Boolean(run) && !run.settled });
  }

  // the sections of the run on screen, each only once it has something to show
  function sections(s) {
    const main = [];
    let side = null;
    if (s && run) {
      if (s.progress.lanes.length) main.push(['lanes', { rows: laneRows(s.progress.lanes) }]);
      const plan = run.plan;
      const planGate = s.pending?.gate === 'plan' ? s.pending : null;
      if (plan || planGate) main.push(['plan', { plan, gate: planGate, failure: s.failure?.message, canApprove: canApprove(planGate), planError: run.planError, planMasked: run.planMasked, stepIndex: s.progress.stepIndex, terminal: TERMINAL.has(s.status) }]);
      if (s.checks.length) main.push(['checks', { checks: s.checks }]);
      const diff = artifacts.get('diff');
      const deliveryGate = s.pending?.gate === 'delivery' ? s.pending : null;
      const finished = TERMINAL.has(s.status) || s.status === 'suspended';
      // said once, where the decision is made: in the delivery gate, else in the result of a finished run
      const evidence = deliveryGate || finished ? evidenceView(deliveryGate?.grounding ?? s.grounding, plan, run.review) : null;
      // the evidence lists every criterion with its decided state, so the review leaves its own list out
      const decided = Boolean(evidence?.criteria.length);
      if (run.review) main.push(['review', { review: run.review, decided }]);
      if (deliveryGate || diff?.content || diff?.loading || diff?.error || s.delivery?.applied === true || s.delivery?.conflicts.length) {
        const patch = diffOf(diff);
        const lines = patch?.lines ?? [];
        const files = deliveryGate?.files.length ? deliveryGate.files : patch?.stats ?? [];
        main.push(['changes', { diff, lines, files, gate: deliveryGate, simulated: s.simulated, failure: s.failure?.message, canApprove: canApprove(deliveryGate), status: s.status, delivery: s.delivery, deliveryMode: s.deliveryMode, sourceDir: s.sourceDir, evidence: deliveryGate ? evidence : null }]);
      }
      if (finished) {
        const report = artifacts.get('report');
        const limits = artifacts.get('report-json');
        const reply = s.reply ?? parseReply(run.chat.find(e => e.type === 'run_reply')?.data)
          ?? list?.runs.find(r => r.runId === run.runId)?.reply;
        main.push(['result', { s, reply, report, limitations: limits?.content ? reportLimitations(limits.content) : [], evidence: deliveryGate ? null : evidence }]);
      }
      const observe = s.grounding?.mode === 'observe';
      const events = activityEvents(run.events);
      if (events.length || run.stderrTail.trim()) side = { events, stderr: run.stderrTail, observe };
    }
    return { sections: main, side };
  }

  // the parts of the page that remember what the reader opened
  const ui = {
    comment(text) { comment = text; },
    tail(id, open) {
      if (open) openTails.add(id);
      else openTails.delete(id);
    },
    fold(name, open) {
      if (open) openFolds.add(name);
      else openFolds.delete(name);
      render();
    },
  };

  // ------------------------------------------------------------ api
  return {
    // the diff of the run on screen, as the Changes side panel shows it: { key, loading, content, truncated, error } or null
    changes: () => artifacts.get('diff') ?? null,
    retryChanges,
    // s: { project, chat }; ws: the project folder
    show(s, ws = '', historical = false) {
      if (scope && s && scope.project === s.project && scope.chat === s.chat && historyOnly === historical) return;
      historyOnly = historical;
      gen += 1;
      scope = s ? { project: s.project, chat: s.chat } : null;
      workspace = ws;
      shownAt = Date.now();
      list = null;
      listError = '';
      picked = null;
      expected = null;
      startedHere = null;
      details.clear();
      busy = '';
      announced = '';
      announceText = '';
      resetRun();
      say('');
      if (historyOnly && scope) {
        poller.stop();
        snap = { shown: false };
        notify();
        void loadList().then((loaded) => { if (loaded) { version++; onUpdate?.({ history: true }); } });
        return;
      }
      if (!scope) {
        snap = { shown: false };
        notify();
        return poller.stop();
      }
      render();
      poller.start();
    },
    hide() {
      if (!scope && !snap.shown) return;
      gen += 1;
      scope = null;
      poller.stop();
      snap = { shown: false };
      notify();
    },
    newRun: startRun,
    canStart,
    polling: () => poller.running(),
    // What the Chat view shows of this chat (chat-adapter-pipeline.js) and what its composer may do, all of it
    // from the one poller above. current: the run shown in full. active: see active().
    chat: () => ({
      version, list, details: [...details.values()], current: run?.runId ?? currentId(),
      run: run && { runId: run.runId, status: run.status, events: run.chat, plan: run.plan, review: run.review },
      loaded: Boolean(list), active: active(), note: note(),
    }),
    // The run on screen for the live panels: the same document, with what the server says about usage, live text
    // and the implemented steps.
    activity: () => ({
      list,
      run: run && {
        // Keep older conversation evidence as well as the independently bounded lifecycle history.
        runId: run.runId, status: run.status, live: run.live,
        events: [...new Map([...run.chat, ...run.events].map((e) => [e.seq, e])).values()].sort((a, b) => a.seq - b.seq),
        plan: run.plan, usage: run.usage, calls: run.calls,
        liveText: run.liveText, liveAt: run.liveAt, stepsDone: run.stepsDone, stepsDoneExact: run.stepsDoneExact,
      },
    }),
    loadRun,
    // the next run for the Chat composer, or null while one cannot start
    nextRun: () => (scope && canStart() && !expected ? nextRun() : null),
    // The conversation is the chat's live run: one picked in the selector gives way to it.
    live() {
      if (!scope || !picked) return;
      picked = null;
      resetRun();
      say('');
      render();
      wake();
    },
    // "Review and decide": the gate that waits, with its controls next in the tab order (the island finds it)
    review() {
      focusOn({ to: 'review' });
      render();
    },
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    decide, cancel, resume, pick, ui,
  };
}

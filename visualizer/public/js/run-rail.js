// The run rail of the Chat view: beside the transcript it says what every agent is doing now, what the run costs
// and how the board stands. A window too narrow for it gets a toggle in the chat header, which opens the same
// content as a drawer, and one live line above the composer. The rail, its drawer and the live line are islands
// (visualizer/src/rail/) drawn from the snapshot this keeps; it is renewed about once a second while a run is going.
import { layoutStore as store } from './layout-store.js';
import { RAIL_KEY, RAIL_WIDE, railMode, parseRailChoice, liveLine, boardSummary, agentsSummary } from './activity-model.js';
import { usageFigures } from './usage-chart.js';
import { plural } from './format.js';
import { undoneMark } from './undo.js';
import { createChatHeadStore } from './chat-head-store.js';

// agents listed before "Show all"; the ones that are active are always among them
export const RAIL_AGENTS_SHOWN = 6;
export const LIVE_OFF = 'This server does not report live text. The lines above come from the event stream.';
const MARK = { undone: ' · undone', partial: ' · partly undone', unrestorable: ' · cannot be undone' };

// The agents the rail lists: the active ones first, then the rest in reading order.
export function railAgents(agents, all = false) {
  const ordered = [...agents.filter((a) => a.live), ...agents.filter((a) => !a.live)];
  const n = Math.max(RAIL_AGENTS_SHOWN, agents.filter((a) => a.live).length);
  return { shown: all ? ordered : ordered.slice(0, n), hidden: all ? 0 : Math.max(0, ordered.length - n) };
}

// viewMode(): 'chat' | 'dashboard'. openBoard(): show the whole board. liveOff(): the chat's server has no /live.
// media: the query that says the window has room for the rail beside the transcript.
// folder(): where the run's changes are, for its outcome (null: the engine keeps them elsewhere). openChanges(): the
// Changes side panel. earlier(): an earlier run of the chat is on screen, not its last one. undo: the outcome's
// "Undo these changes" (undo-panel.js), told which run it is under; its point(runId) is the run's restore point.
// head: the chat header (chat-head-store.js), whose Run toggle this fills and answers. hasBoard(): the chat on screen
// plans milestones (a task chat does not).
export function createRunRail({
  viewMode, openBoard, liveOff = () => false, media = matchMedia(RAIL_WIDE), folder = () => null, openChanges = null, earlier = () => false, undo = null,
  head = createChatHeadStore(), hasBoard = () => true, initiallyCollapsed = false,
}) {
  const listeners = new Set();
  // the choice lasts across chats and reloads, like the view switch
  const saved = store.get(RAIL_KEY);
  let collapsed = saved == null ? initiallyCollapsed : parseRailChoice(saved);
  let overlay = false;
  let view = null;
  // bumped by reset(): the island forgets who was open and what was shown in full
  let epoch = 0;
  let focus = { to: null, seq: 0 };
  let snap = null;

  const mode = () => railMode({ view: viewMode(), run: Boolean(view?.runId), wide: media.matches, collapsed, overlay });
  const want = (to) => { focus = { to, seq: focus.seq + 1 }; };

  // what the run produced and where: what its restore point wrote into the folder, else what the agents wrote,
  // which may never have reached it (a milestone that was not integrated)
  function filesLine() {
    const o = view?.outcome;
    if (!o) return null;
    const point = undo?.point?.(view.runId) ?? null;
    const kept = Number.isInteger(point?.files) && !point.unreadable;
    const n = kept ? point.files : view.integrated?.total ?? view.written ?? 0;
    const where = n ? folder() : null;
    if (!where) return null;
    const mark = kept ? undoneMark(point) : '';
    const limited = !kept && !view.integrated && view.writtenLimited;
    return { text: `${limited ? 'At least ' : ''}${plural(n, 'file')} ${kept ? 'changed in' : view.integrated ? 'integrated into' : 'written by the agents for'} `, folder: where, mark: mark ? MARK[mark] : '' };
  }

  function compute(m) {
    const figs = view?.runId ? usageFigures(view.usage) : null;
    const costs = [];
    if (figs && view.usage?.run?.cost != null) costs.push(figs.cost);
    if (figs?.chat && view.usage.chat.cost != null && !earlier()) costs.push(`chat ${figs.chat.cost}`);
    return {
      mode: m, overlay, epoch, runId: view?.runId ?? null,
      // the rail's own content is drawn only while it is on screen
      view: m === 'open' || m === 'overlay' ? view : null,
      status: view ? [view.live ? 'live' : 'ended', agentsSummary(view.agents)].filter(Boolean).join(' · ') : '',
      agentsTitle: view?.live ? 'Agents now' : 'Agents', agentsAside: view ? agentsSummary(view.agents) : '',
      liveOff: Boolean(view?.live && liveOff()), liveNote: LIVE_OFF,
      cost: view?.outcome ? usageFigures(view.usage).cost : '', files: filesLine(), canOpenChanges: Boolean(openChanges),
      board: view && hasBoard() ? { summary: boardSummary(view.board), notice: view.board.notice?.text ?? '', loud: Boolean(view.board.notice?.loud) } : null,
      // the cost stays on screen while the rail is not: the toggle carries it, and says which run it is the cost of
      toggle: { label: view?.live || earlier() || !view?.runId ? 'Run' : 'Last run', fig: costs.join(' · ') },
      liveLine: view ? liveLine(view, m) : '',
      focus,
    };
  }

  // Where the rail is, and what follows from it for the toggle, the drawer and the page.
  function sync() {
    if (overlay && (media.matches || viewMode() !== 'chat' || !view?.runId)) overlay = false;
    const m = mode();
    document.body.dataset.rail = m;
    head.set('rail', { shown: m !== 'none', expanded: m === 'open' || m === 'overlay', controls: media.matches ? 'run-rail' : 'rail-dialog', popup: !media.matches });
    return m;
  }

  function changed() {
    const m = sync();
    snap = compute(m);
    head.set('rail', snap.toggle);
    // the outcome's undo follows the run on screen
    if (view) undo?.render({ runId: view.runId, over: Boolean(view.outcome) && !view.live, folder: view.outcome ? folder() : null });
    for (const fn of listeners) fn();
  }

  function render(next = view) {
    view = next;
    if (!view) return;
    changed();
  }

  // focus: where the focus goes after (a part id of the chat header, or the live line)
  function setOpen(next, { focus: to = null } = {}) {
    if (media.matches) {
      collapsed = !next;
      store.set(RAIL_KEY, collapsed ? 'closed' : 'open');
      changed();
      // the toggle is the chat header's
      if (to === 'rail-toggle') head.want('rail-toggle');
      else if (to) want(to);
      return undefined;
    }
    if (!next) return closeOverlay();
    if (overlay) return;
    overlay = true;
    want('rail-dialog-close');
    changed();
  }

  // the drawer closed: the focus goes back to what opened it
  function closeOverlay() {
    if (!overlay) return;
    overlay = false;
    changed();
    if (snap.liveLine) want('run-live-line');
    else head.want('rail-toggle');
    changed();
  }

  head.on('rail', () => setOpen(!(mode() === 'open' || mode() === 'overlay'), { focus: 'rail-toggle' }));
  media.addEventListener?.('change', () => changed());

  snap = compute('none');
  return {
    head,
    render,
    mode,
    // the rail for its islands, and what they hand back
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    close: () => setOpen(false, { focus: 'rail-toggle' }),
    closeOverlay,
    // the live line: the rail, as a column or a drawer
    openFromLine: () => setOpen(true, { focus: 'rail-toggle' }),
    openBoard: () => openBoard?.(),
    // the panel opens beside the transcript; a rail shown as a drawer would cover it, and hands the focus back first
    openChanges() {
      if (!overlay) return openChanges?.();
      overlay = false;
      changed();
      openChanges?.();
    },
    // another chat: nobody of the previous one is listed, and nothing of it is open
    reset() {
      epoch += 1;
      view = null;
      overlay = false;
      changed();
    },
  };
}

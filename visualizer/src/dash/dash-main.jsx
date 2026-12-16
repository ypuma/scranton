// The Dashboard's work column: the Agents row, the instance lanes, the board and cost and usage, each a section
// that folds (public/js/folds.js remembers which). Drawn with the ids and classes of the older page.
import { useState } from 'react';
import { useStore } from '../use-store.js';
import { Flow } from '../flow/flow.jsx';
import { Board } from '../shared/board.jsx';
import { LiveBlock } from '../shared/text.jsx';
import { UsageChart } from '../shared/usage-chart.jsx';

const Chevron = () => (
  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" strokeLinecap="round" /></svg>
);

// The chevron button is the control; a press on the rest of the header is a shortcut for it, and a control inside
// the header keeps its own press.
function Fold({ folds, name, title, titleId, heading: H = 'h2', className, id, headClass = '', hidden, head, children }) {
  const open = Boolean(useStore(folds)[name]);
  const flip = () => folds.toggle(name);
  return (
    <section className={`section ${className}`} id={id} aria-labelledby={titleId} data-fold={name} data-open={String(open)} hidden={hidden}>
      <header className={`section-head${headClass ? ` ${headClass}` : ''}`} onClick={(ev) => { if (!ev.target.closest('button, a, input, select, summary')) flip(); }}>
        <button type="button" className="fold-toggle" id={`fold-${name}-toggle`} aria-expanded={open} aria-controls={`fold-${name}`} aria-labelledby={titleId} onClick={(ev) => { ev.stopPropagation(); flip(); }}><Chevron /></button>
        <H id={titleId}>{title}</H>
        {head}
      </header>
      <div className="fold-body" id={`fold-${name}`}><div className="fold-inner">{children}</div></div>
    </section>
  );
}

const Badge = ({ text, title, tone }) => <span className="badge" title={title || undefined} data-tone={tone || undefined}>{text}</span>;

function Lane({ r, serial, open, onToggle, onMessage }) {
  const identity = serial ? { 'data-role': r.id } : { 'data-lane': r.id };
  return (
    <li className="lane" {...identity} data-status={r.status} data-agent={r.agent} data-live={String(r.live)} data-gate={r.gate?.result}>
      <span className="lane-glyph" aria-hidden="true">{r.glyph}</span>
      {/* "Developer · m1"; the instance id and what the agent does are a hover away */}
      <div className="lane-id"><span className="lane-name mono" title={r.nameTitle}>{r.label}</span><span className="lane-role" title={r.role}>{r.role}</span></div>
      <span className="badge lane-state" data-tone={r.tone}>{r.status}</span>
      {r.gate ? <p className="lane-activity lane-verdict" title={r.gate.title}>{r.gate.text}</p> : <p className="lane-activity mono" title={r.activity}>{r.activity || '-'}</p>}
      <div className="lane-badges">{r.badges.map(([t, title, tone]) => <Badge key={t} text={t} title={title} tone={tone} />)}</div>
      {r.message ? <button type="button" className="btn btn-small" data-message={r.id} aria-label={`Message ${r.label}`} onClick={() => onMessage(r.id)}>Message</button> : <span />}
      {r.doing && <LiveBlock agent={r.doing} open={open} onToggle={onToggle} />}
    </li>
  );
}

function Lanes({ l, onMessage }) {
  // the ids whose live text is shown in full: kept while the lanes are drawn again
  const [open, setOpen] = useState(() => new Set());
  const toggle = (id, on) => setOpen((prev) => {
    const next = new Set(prev);
    if (on) next.add(id);
    else next.delete(id);
    return next;
  });
  return (
    <ul className="lanes" id="lanes" aria-labelledby="h-lanes">
      {l.rows.length ? l.rows.map((r) => <Lane key={r.id} r={r} serial={l.serial} open={open.has(r.id)} onToggle={(on) => toggle(r.id, on)} onMessage={onMessage} />)
        : <li className="placeholder">No instance has started yet</li>}
    </ul>
  );
}

// the lanes list on its own, from lanes.js (the work column draws it inside its section)
export function LanesList({ store, onMessage }) {
  return <Lanes l={useStore(store)} onMessage={onMessage} />;
}

// stores: { folds, flow, lanes, boards, dashboard }; actions: { message(id), openPlan() }
export function DashMain({ stores, actions }) {
  const l = useStore(stores.lanes);
  const b = useStore(stores.boards);
  const d = useStore(stores.dashboard);
  const team = b.rv && b.engine === 'team';
  return (
    <div className="dash-main" id="dash-main">
      <Fold folds={stores.folds} name="agents" title="Agents" titleId="h-pipeline" className="agents"
        head={<span className="section-aside" id="pipeline-aside" title={d?.agentsAside.title}>{d?.agentsAside.text}</span>}>
        <Flow store={stores.flow} />
      </Fold>
      <Fold folds={stores.folds} name="lanes" title={l.heading} titleId="h-lanes" heading="h3" className="lanes-block" id="lanes-block" headClass="lanes-head" hidden={l.hidden}
        head={l.exec && (
          <span className="lanes-exec" id="lanes-exec">
            {/* the gist first; the slots and the badges after it are detail the folded section leaves out */}
            <span>{l.exec.gist}</span>{l.exec.detail && <span className="lanes-detail">{l.exec.detail}</span>}
            {l.exec.badges.map(([t, title, tone]) => <Badge key={t} text={t} title={title} tone={tone} />)}
          </span>
        )}>
        <Lanes l={l} onMessage={actions.message} />
      </Fold>
      {/* a task run has no plan or milestones: no board to show */}
      <Fold folds={stores.folds} name="board" title="Board" titleId="h-board" className="board-panel" hidden={b.task}
        head={<>
          <span className="section-aside" id="board-aside" title={b.summary}>{b.summary}</span>
          <button type="button" className="btn btn-small btn-quiet section-action" id="board-plan" aria-controls="side-panel" hidden={!b.plan} onClick={() => actions.openPlan()}>Read the plan</button>
        </>}>
        <div className="board" id="board">{team && <Board b={b.rv.board} name="board" />}</div>
      </Fold>
      <Fold folds={stores.folds} name="usage" title="Cost and usage" titleId="h-usage" className="usage-panel">
        <div id="usage-panel">{team && <UsageChart usage={b.rv.usage} live={b.rv.live} table height={180} id="dash-usage" />}</div>
      </Fold>
    </div>
  );
}

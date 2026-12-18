// The Dashboard's work column: the Agents row, the instance lanes, the board and cost and usage, each a section
// that folds (public/js/folds.js remembers which). Drawn with the ids and classes of the older page.
import { Fragment, memo, useState } from 'react';
import { HStack } from '@astryxdesign/core/HStack';
import { plural, formatTokens, formatCost } from '/js/format.js';
import { Arrange, ModuleTools, useModuleLayout } from '../shared/module-layout.jsx';
import { ToolActivity } from './tool-activity.jsx';
import { useStore } from '../use-store.js';
import { Flow } from '../flow/flow.jsx';
import { Board } from '../shared/board.jsx';
import { LiveBlock } from '../shared/text.jsx';
import { UsageChart } from '../shared/usage-chart.jsx';

const Chevron = () => (
  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" strokeLinecap="round" /></svg>
);

const ORDER = ['agents', 'tools', 'lanes', 'board', 'usage'];

// Don't mount unseen bodies. Retain the last tree while folded to preserve controls and selections.
const Body = memo(({ open, children }) => open ? children : null, (_, next) => !next.open);

const Badges = ({ rows }) => rows.map(([text, title, tone], i) => <Badge key={text + i} text={text} title={title} tone={tone} />);

// The chevron button is the control; a press on the rest of the header is a shortcut for it, and a control inside
// the header keeps its own press.
function Fold({ folds, name, title, titleId, heading: H = 'h2', className, id, headClass = '', hidden, head, children }) {
  const open = Boolean(useStore(folds)[name]);
  const flip = () => folds.toggle(name);
  return (
    <section className={`section ${className}`} id={id} aria-labelledby={titleId} data-fold={name} data-open={String(open)} hidden={hidden}>
      <header className={`section-head${headClass ? ` ${headClass}` : ''}`} onClick={(ev) => { if (!ev.target.closest('button, a, input, select, summary') && !String(globalThis.getSelection?.() ?? '')) flip(); }}>
        <button type="button" className="fold-toggle" id={`fold-${name}-toggle`} aria-expanded={open} aria-controls={`fold-${name}`} aria-labelledby={titleId} onClick={(ev) => { ev.stopPropagation(); flip(); }}><Chevron /></button>
        <H id={titleId}>{title}</H>
        {head}
      </header>
      <div className="fold-body" id={`fold-${name}`} inert={!open}><div className="fold-inner"><Body open={open}>{children}</Body></div></div>
    </section>
  );
}

const Badge = ({ text, title, tone }) => <span className="badge" title={title || undefined} data-tone={tone || undefined}>{text}</span>;

function Lane({ r, serial, open, onToggle, onMessage, onInspect }) {
  const identity = serial ? { 'data-role': r.id } : { 'data-lane': r.id };
  return (
    <li className="lane" {...identity} data-status={r.status} data-agent={r.agent} data-live={String(r.live)} data-gate={r.gate?.result}>
      <span className="lane-glyph" aria-hidden="true">{r.glyph}</span>
      {/* "Developer · m1"; the instance id and what the agent does are a hover away */}
      <div className="lane-id"><span className="lane-name mono" title={r.nameTitle}>{r.label}</span><span className="lane-role" title={r.role}>{r.role}</span></div>
      <span className="badge lane-state" data-tone={r.tone}>{r.status}</span>
      {r.gate ? <p className="lane-activity lane-verdict" title={r.gate.title}>{r.gate.text}</p> : <p className="lane-activity mono" title={r.activity}>{r.activity || '-'}</p>}
      <div className="lane-badges"><Badges rows={r.badges} /></div>
      <HStack className="lane-actions" gap={1} wrap="wrap">
        {onInspect && <button type="button" className="btn btn-quiet btn-small" data-events={r.id}
          aria-label={`Events for ${r.label}`} onClick={() => onInspect(r.id)}>Events</button>}
        {r.message && <button type="button" className="btn btn-small" data-message={r.id} aria-label={`Message ${r.label}`} onClick={() => onMessage(r.id)}>Message</button>}
      </HStack>
      {r.doing && <LiveBlock agent={r.doing} open={open} onToggle={onToggle} />}
    </li>
  );
}

function Lanes({ l, onMessage, onInspect }) {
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
      {l.rows.length ? l.rows.map((r) => <Lane key={r.id} r={r} serial={l.serial} open={open.has(r.id)} onToggle={(on) => toggle(r.id, on)} onMessage={onMessage} onInspect={onInspect} />)
        : <li className="placeholder">No instance has started yet</li>}
    </ul>
  );
}

// the lanes list on its own, from lanes.js (the work column draws it inside its section)
export function LanesList({ store, onMessage }) {
  const l = useStore(store);
  return <Lanes l={l} onMessage={onMessage} />;
}

function AgentCount({ store, active }) {
  const d = useStore(store, active);
  return <small className="section-aside" id="pipeline-aside" title={d?.agentsAside.title}>{d?.agentsAside.text}</small>;
}

function ToolCount({ data }) {
  const words = [plural(data.rows.length, 'call'), data.issues && plural(data.issues, 'issue'),
    data.pending && data.pending + ' running'].filter(Boolean).join(' · ');
  return <small className="section-aside" data-issues={data.issues > 0 || undefined} title={words}>{words}</small>;
}

function Workspace({ stores, actions, active }) {
  const l = useStore(stores.lanes, active);
  const b = useStore(stores.boards, active);
  const data = useStore(stores.tools, active);
  const open = useStore(stores.folds);
  const team = b.rv && b.engine === 'team';
  const u = team && b.rv.usage?.run;
  const usage = b.rv?.usage?.simulated ? 'Simulated usage' : u ? [formatTokens(u.tokens) + ' tokens', u.cost !== null && formatCost(u.cost)].filter(Boolean).join(' · ') : '';
  const items = [
    { name: 'agents', title: 'Agents', shown: !b.task },
    { name: 'tools', title: 'Tools', shown: Boolean(data) },
    { name: 'lanes', title: l.heading, shown: !l.hidden },
    { name: 'board', title: 'Board', shown: !b.task },
    { name: 'usage', title: 'Cost and usage', shown: true },
  ].filter(x => x.shown);
  const layout = useModuleLayout('scranton.dashboard.layout', ORDER, items);
  const all = items.every(item => open[item.name]);
  const toggleAll = () => stores.folds.set(items.map(item => item.name), !all);
  const parts = {
    agents: <Fold folds={stores.folds} name="agents" title="Agents" titleId="h-pipeline" className="agents"
      head={<AgentCount store={stores.dashboard} active={active} />}>
      <Flow store={stores.flow} />
    </Fold>,
    tools: data && <Fold folds={stores.folds} name="tools" title="Tools" titleId="h-tools" className="tools-block"
      head={<ToolCount data={data} />}>
      <ToolActivity key={data.runId} data={data} />
    </Fold>,
    lanes: <Fold folds={stores.folds} name="lanes" title={l.heading} titleId="h-lanes" heading="h3" className="lanes-block" id="lanes-block" headClass="lanes-head" hidden={l.hidden}
      head={l.exec && (
        <span className="lanes-exec" id="lanes-exec" data-issues={l.exec.problems > 0 || undefined}>
          <span>{l.exec.gist}</span>{l.exec.detail && <span className="lanes-detail">{l.exec.detail}</span>}
          <Badges rows={l.exec.badges} />
        </span>
      )}>
      <Lanes key={l.runId} l={l} onMessage={actions.message} onInspect={actions.inspect} />
    </Fold>,
    board: <Fold folds={stores.folds} name="board" title="Board" titleId="h-board" className="board-panel" hidden={b.task}
      head={<>
        <span className="section-aside" id="board-aside" title={b.summary}>{b.summary}</span>
        <button type="button" className="btn btn-small btn-quiet section-action" id="board-plan" aria-controls="side-panel" hidden={!b.plan} onClick={() => actions.openPlan()}>Read the plan</button>
      </>}>
      <div className="board" id="board">{team && <Board b={b.rv.board} name="board" />}</div>
    </Fold>,
    usage: <Fold folds={stores.folds} name="usage" title="Cost and usage" titleId="h-usage" className="usage-panel"
      head={<small className="section-aside" title={usage}>{usage}</small>}>
      <div id="usage-panel">{team && <UsageChart usage={b.rv.usage} live={b.rv.live} table height={180} id="dash-usage" />}</div>
    </Fold>,
  };
  return (
    <div className="dash-main" id="dash-main">
      <ModuleTools layout={layout} heading="Overview" all={all} toggleAll={toggleAll} />
      {layout.editing && <Arrange items={layout.ordered} move={layout.move} />}
      <section aria-label="Run modules" className="pv-layout dash-layout" hidden={layout.editing} data-layout={layout.list ? 'list' : 'grid'}>
        {layout.ordered.map(({ name }) => <Fragment key={name}>{parts[name]}</Fragment>)}
      </section>
    </div>
  );
}

export function DashMain({ stores, actions }) {
  const active = useStore(stores.visible) ?? true;
  const [shown, setShown] = useState(active);
  if (!shown && !active) return null;
  if (!shown) setShown(true);
  return <Workspace stores={stores} actions={actions} active={active} />;
}

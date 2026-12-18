// The run rail of the Chat view: the run's status, its outcome (result, milestones, duration, cost, the files it
// changed and the undo), the access it was granted outside the project, the agents and what each is doing, cost and
// usage, and the board. A column beside the transcript, or the same content in a drawer when the window is narrow;
// the live line above the composer opens it. Rendered from run-rail.js and undo-panel.js. The <aside> keeps the older
// page's .rail class for its place in the shell.
import { PanelDivider } from '../shared/panel-divider.jsx';
import { useEffect, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Drawer, DrawerHeader } from '@astryxdesign/core/Drawer';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Layout, LayoutContent } from '@astryxdesign/core/Layout';
import { railAgents } from '/js/run-rail.js';
import { STATUS_GLYPH } from '/js/pipeline.js';
import { useStore } from '../use-store.js';
import { CopyButton, LiveBlock, PathText } from '../shared/text.jsx';
import { BudgetSummary } from '../shared/budget-summary.jsx';
import { UsageChart } from '../shared/usage-chart.jsx';

const Chevron = () => <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" strokeLinecap="round" /></svg>;
const focusable = (id) => {
  const el = document.getElementById(id);
  return el?.matches('button, [tabindex]') ? el : el?.querySelector('button') ?? el;
};

function Section({ id, title, aside, children, ...rest }) {
  return (
    <section className="rail-sec" aria-labelledby={`${id}-title`} {...rest}>
      <header className="rail-sec-head">
        <h3 id={`${id}-title`}>{title}</h3>
        {aside && <span className="section-aside" id={`${id}-aside`}>{aside}</span>}
      </header>
      {children}
    </section>
  );
}

function Files({ list, label }) {
  if (!list.length) return null;
  return (
    <ul className="outcome-conflicts" aria-label={label}>
      {list.map((c) => <li key={c.path}><span className="mono" title={c.path}>{c.path}</span> <span className="hint">{c.reason}</span></li>)}
    </ul>
  );
}

function Undo({ undo }) {
  const u = useStore(undo);
  useEffect(() => {
    if (!u?.focus?.to) return;
    requestAnimationFrame(() => document.getElementById(u.focus.to)?.focus());
  }, [u?.focus?.seq]);
  if (!u?.shown) return null;
  return (
    <div className="outcome-undo" id="rail-undo">
      {u.said && <p className="outcome-undone" id="rail-undo-done">{u.said}</p>}
      {u.offer && <Button id="rail-undo-run" size="sm" label={u.label} aria-haspopup="dialog" isDisabled={u.disabled} onClick={() => undo.undo()} />}
      {u.result && <p className="outcome-undo-result" id="rail-undo-result" tabIndex={-1}>{u.result}</p>}
      <Files list={u.changed} label="Files the undo did not put back" />
      {u.stuckText && <p className="outcome-undo-stuck" id="rail-undo-stuck-text">{u.stuckText}</p>}
      <Files list={u.stuck} label={u.stuckText} />
      {u.blockedText && <p className="outcome-undo-stuck" id="rail-undo-blocked-text">{u.blockedText}</p>}
      <Files list={u.blocked} label={u.blockedText} />
      {u.warnings.length > 0 && <ul className="outcome-conflicts" id="rail-undo-warnings" aria-label="Warnings of the undo">{u.warnings.map((w) => <li key={w}>{w}</li>)}</ul>}
      {u.force && <Button id="rail-undo-force" size="sm" label={u.forceLabel} aria-haspopup="dialog" isDisabled={u.disabled} onClick={() => undo.force()} />}
    </div>
  );
}

function Outcome({ s, rail, undo }) {
  const o = s.view.outcome;
  if (!o) return null;
  return (
    <Section id="rail-outcome" title="Outcome">
      <dl className="outcome-figs">
        <div className="outcome-fig"><dt>Result</dt><dd className="outcome-result" id="rail-outcome-result" data-tone={o.tone || undefined}>{o.label}</dd></div>
        {o.done && <div className="outcome-fig" id="rail-outcome-done-fig"><dt id="rail-outcome-unit">{o.unit}</dt><dd id="rail-outcome-done">{o.done}</dd></div>}
        {o.duration && <div className="outcome-fig" id="rail-outcome-duration-fig"><dt>Duration</dt><dd id="rail-outcome-duration">{o.duration}</dd></div>}
        <div className="outcome-fig"><dt>Cost</dt><dd id="rail-outcome-cost">{s.cost}</dd></div>
      </dl>
      {s.files && (
        <p className="outcome-files" id="rail-outcome-files">
          {/* the folder as a path: it wraps between its folders, says itself whole in its title and can be copied */}
          <span id="rail-outcome-files-text">{s.files.text}<span className="path-line"><PathText path={s.files.folder} /><CopyButton text={s.files.folder} what="the folder path" /></span>{s.files.mark}</span>{' '}
          {s.canOpenChanges && <button type="button" className="link-btn" id="rail-outcome-changes" aria-controls="side-panel" onClick={() => rail.openChanges()}>Open changes</button>}
        </p>
      )}
      <Undo undo={undo} />
    </Section>
  );
}

function Access({ a }) {
  if (!a) return null;
  return (
    <Section id="rail-access" title="Access" aside={a.label} className="rail-sec rail-access">
      {a.entries.length > 0 && (
        <ul className="access-list" id="rail-access-list" aria-label="Access outside the project">
          {a.entries.map((x) => (
            <li key={`${x.path}:${x.status}`} className="access-item" data-status={x.status} data-protected={x.protected || undefined}>
              <PathText path={x.path} className="access-path mono" /><span className="access-line">{x.line}</span>
              {x.quote && <q className="access-quote">{x.quote}</q>}
            </li>
          ))}
        </ul>
      )}
      {a.writeCount > 0 && (
        <>
          <p className="access-writes-title" id="rail-writes-title">{`${a.writeCount === 1 ? '1 file' : `${a.writeCount} files`} written outside the project, not covered by undo`}</p>
          <ul className="access-writes" id="rail-writes" aria-labelledby="rail-writes-title">{a.writes.map((p) => <li key={p}><PathText path={p} /></li>)}</ul>
        </>
      )}
    </Section>
  );
}

function Agents({ s, epoch }) {
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState(() => new Set());
  // another chat: nobody is shown in full, the short list again
  useEffect(() => { setAll(false); setOpen(new Set()); }, [epoch]);
  const v = s.view;
  const { shown, hidden } = railAgents(v.agents, all);
  const toggle = (id, on) => setOpen((prev) => {
    const next = new Set(prev);
    if (on) next.add(id);
    else next.delete(id);
    return next;
  });
  return (
    <Section id="rail-agents" title={s.agentsTitle} aside={s.agentsAside}>
      <ul className="acts" id="rail-agents" aria-labelledby="rail-agents-title">
        {shown.map((a) => (
          <li key={a.id} className="act" data-status={a.status} data-live={String(a.live)} data-gate={a.gate || undefined}>
            <div className="act-head">
              <span className="act-glyph" aria-hidden="true">{STATUS_GLYPH[a.status] ?? (a.status === 'rejected' ? STATUS_GLYPH.cancelled : '○')}</span>
              <span className="act-name mono" title={[a.name, a.about].filter(Boolean).join(': ')}>{a.name}</span>
              <span className="act-role" title={a.role}>{a.role}</span>
              <span className="act-status">{a.status}</span>
            </div>
            <p className="act-line" title={a.line}>{a.line}</p>
            <LiveBlock agent={a} open={open.has(a.id)} onToggle={(on) => toggle(a.id, on)} />
          </li>
        ))}
      </ul>
      {!v.agents.length && <p className="placeholder" id="rail-agents-empty">No agent has started yet</p>}
      {(hidden > 0 || (all && v.agents.length > 6)) && (
        <button type="button" className="msg-more" id="rail-agents-more" aria-controls="rail-agents" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `Show all ${v.agents.length} agents`}
        </button>
      )}
      {s.liveOff && <p className="live-note" id="rail-live-note">{s.liveNote}</p>}
    </Section>
  );
}

function Usage({ s }) {
  const v = s.view;
  // the diagram of a run that is over is opened by the human; a run that is going always shows it
  const [chart, setChart] = useState({ run: null, open: false });
  const open = v.live || (chart.run === v.runId && chart.open);
  return (
    <Section id="rail-usage" title="Cost and usage">
      <BudgetSummary usage={v.usage} compact />
      <div id="rail-usage" data-chart={open ? 'open' : 'closed'}>
        <UsageChart usage={v.usage} live={v.live} height={132} id="rail-usage" />
      </div>
      {!v.live && (
        <button type="button" className="msg-more" id="rail-usage-more" aria-controls="rail-usage" aria-expanded={open} onClick={() => setChart({ run: v.runId, open: !open })}>
          {open ? 'Hide chart' : 'Show chart'}
        </button>
      )}
    </Section>
  );
}

function Body({ s, rail, undo }) {
  return (
    <div className="rail-body" id="rail-body">
      <Outcome s={s} rail={rail} undo={undo} />
      <Access a={s.view.access ?? null} />
      <Agents s={s} epoch={s.epoch} />
      <Usage s={s} />
      {/* a task run has no plan or milestones: no board */}
      {s.board && (
        <Section id="rail-board" title="Board">
          <button type="button" className="rail-board" id="rail-board" aria-haspopup="dialog" onClick={() => rail.openBoard()}>
            <span className="rail-board-summary" id="rail-board-summary">{s.board.summary}</span>
            <span className="rail-board-open">Open board</span>
          </button>
          {s.board.notice && <p className="board-notice" id="rail-board-notice" role="status" aria-live="polite" data-loud={String(s.board.loud)}>{s.board.notice}</p>}
        </Section>
      )}
    </div>
  );
}

export function Rail({ rail, undo }) {
  const s = useStore(rail);
  useEffect(() => {
    if (!s.focus.to) return;
    requestAnimationFrame(() => focusable(s.focus.to)?.focus());
  }, [s.focus.seq]);
  const status = <span className="rail-status" id="rail-status" role="status" aria-live="polite" title={s.status}>{s.status}</span>;
  return (
    <>
      {s.mode === 'open' && <PanelDivider panel="run" />}
      <aside className="rail" id="run-rail" aria-labelledby="rail-title" hidden={s.mode !== 'open'}>
        <header className="rail-head">
          <h2 id="rail-title">Run</h2>
          {status}
          <IconButton id="rail-close" icon={<Chevron />} label="Hide the run panel" variant="ghost" size="sm" onClick={() => rail.close()} />
        </header>
        {s.mode === 'open' && s.view && <Body s={s} rail={rail} undo={undo} />}
      </aside>
      <Drawer isOpen={s.mode === 'overlay'} onOpenChange={(o) => { if (!o) rail.closeOverlay(); }} label="Run" width={440} id="rail-dialog">
        <Layout
          header={<DrawerHeader title={<span id="rail-dialog-title">Run</span>} onOpenChange={(o) => { if (!o) rail.closeOverlay(); }} hasDivider />}
          content={<LayoutContent padding={0}>{s.mode === 'overlay' && s.view && <Body s={s} rail={rail} undo={undo} />}</LayoutContent>}
        />
      </Drawer>
    </>
  );
}

// the one live line above the composer, while the rail is out of sight: it opens it
export function LiveLine({ rail }) {
  const s = useStore(rail);
  if (!s.liveLine) return null;
  return (
    <button type="button" className="live-line" id="run-live-line" data-notice={s.board?.notice === s.liveLine || undefined} aria-haspopup="dialog" title="Open the run panel" onClick={() => rail.openFromLine()}>
      <span className="live-line-glyph" aria-hidden="true">◐</span>
      <span className="live-line-text" id="run-live-text">{s.liveLine}</span>
      <span className="sr-only">Open the run panel</span>
    </button>
  );
}


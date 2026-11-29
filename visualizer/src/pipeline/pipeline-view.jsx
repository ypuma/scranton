// The main area of a pipeline chat (.enma/pipeline-contract.md section 10), drawn from public/js/pipeline-view.js:
// the run line, the phase stepper, the live board and usage, and the Plan, Checks, Review, Changes, Result and
// Activity sections, each only once it has something to show. Plans, diffs, reports and events quote the repository
// and the models: all of it is text.
import { Fragment, useEffect, useLayoutEffect, useRef } from 'react';
import { EVENTS_SHOWN, OUTPUT_LINES, REPORT_WRAP } from '/js/pipeline-view.js';
import { actionLabel, eventText, revealBidi, folderName, riskFlagText, eventLoud, nodeLabel, RUN_STATUS, TERMINAL, DIFF_LINES_SHOWN, COMMENT_MAX } from '/js/pipeline-model.js';
import { countLines } from '/js/long-text.js';
import { formatWhen } from '/js/format.js';
import { useStore } from '../use-store.js';
import { CopyButton } from '../shared/text.jsx';
import { FoldMore, clampOf } from '../shared/fold.jsx';
import { Board } from '../shared/board.jsx';
import { UsageChart } from '../shared/usage-chart.jsx';

const STEP_GLYPH = { done: '✓', current: '●', waiting: '■', stopped: '–', failed: '✕', pending: '○' };
const STEP_WORD = { done: 'done', current: 'in progress', waiting: 'waiting for you', stopped: 'stopped here', failed: 'failed here', pending: 'not reached' };
const CHECK_GLYPH = { passed: '✓', failed: '✕', timed_out: '✕', error: '!' };

function Section({ name, title, aside = '', children }) {
  return (
    <section className="pv-section" data-section={name} aria-labelledby={`pv-h-${name}`}>
      <header className="section-head">
        <h3 className="pv-h" tabIndex={-1} data-heading="true" id={`pv-h-${name}`}>{title}</h3>
        {aside && <span className="section-aside">{aside}</span>}
      </header>
      {children}
    </section>
  );
}

const Sub = ({ children }) => <h4 className="pv-sub">{children}</h4>;
const Id = ({ children }) => <span className="mono pv-id">{children}</span>;

function Gate({ gate, title, deciding, view, actions, children }) {
  const sent = deciding?.gate === gate && !deciding.error;
  return (
    <div className="pv-gate" data-gate={gate}>
      <div className="hitl-head">
        <span className="hitl-mark" aria-hidden="true">■</span>
        {/* where the Chat view's "Review and decide" lands: the question, with its controls next in the tab order */}
        <strong className="pv-gate-title" tabIndex={-1} data-focus="gate-title">{title}</strong>
      </div>
      {children}
      <div className="hitl-actions" role="group" aria-label={title}>
        {actions.map(([label, decision, primary, extra = {}]) => (
          <button key={decision} type="button" className={primary ? 'btn btn-primary' : 'btn'} data-focus={`${gate}-${decision}`} data-decision={decision} disabled={sent}
            onClick={() => view.decide(gate, decision)} {...extra}>{label}</button>
        ))}
      </div>
      <p className="hitl-status" tabIndex={-1} data-focus="gate-status" data-tone={deciding?.gate === gate ? (deciding.error ? 'error' : 'busy') : undefined}>
        {deciding?.gate === gate ? deciding.error || 'Decision sent. Waiting for the engine to take it up...' : ''}
      </p>
    </div>
  );
}

const RiskFlags = ({ flags }) => <ul className="pv-flags">{flags.map((f, i) => <li key={i} className="badge" data-tone="loud">{riskFlagText(f)}</li>)}</ul>;

function PlanSection({ d, snap, view }) {
  const { plan, gate } = d;
  const sent = snap.deciding?.gate === 'plan' && !snap.deciding.error;
  return (
    <Section name="plan" title="Plan" aside={plan ? `${plan.steps.length} step${plan.steps.length === 1 ? '' : 's'}` : ''}>
      {gate && (
        <Gate gate="plan" deciding={snap.deciding} view={view}
          title={gate.revision > 0 ? `Revised plan (revision ${gate.revision}) waits for your approval` : 'The plan waits for your approval'}
          actions={[['Approve plan', 'approve', true], ['Reject plan', 'reject', false]]}>
          {gate.revision > 0 && gate.replanReason && <p className="pv-text pv-reason">{`Why: ${gate.replanReason}`}</p>}
          {gate.riskFlags.length ? <RiskFlags flags={gate.riskFlags} /> : <p className="hint">No risk flag was raised.</p>}
          <div className="field">
            <label htmlFor="pv-plan-comment">Comment <span className="hint">optional, kept with the decision</span></label>
            <textarea className="pv-comment" id="pv-plan-comment" rows={2} maxLength={COMMENT_MAX} data-focus="plan-comment" disabled={sent}
              defaultValue={snap.comment} onInput={(ev) => view.ui.comment(ev.target.value)} />
            {/* dictation.js fills it in once it is on the page */}
            <span className="dictate" data-dictate="pv-plan-comment" hidden />
          </div>
        </Gate>
      )}
      {!plan ? <p className="hint">The plan is being loaded...</p> : <>
        {plan.summary && <p className="pv-text">{plan.summary}</p>}
        {plan.criteria.length > 0 && <><Sub>Acceptance criteria</Sub><ul className="pv-list">{plan.criteria.map((c) => (
          <li key={c.id}><Id>{c.id}</Id> <span>{c.text}</span>{c.verifiedBy && <> <span className="hint">{`verified by ${c.verifiedBy}`}</span></>}</li>
        ))}</ul></>}
        {plan.steps.length > 0 && <><Sub>Steps</Sub><ol className="pv-steps">{plan.steps.map((st, i) => (
          <li key={st.id || i} className="pv-plan-step" aria-current={i === d.stepIndex && !d.terminal ? 'step' : undefined}>
            <div className="pv-step-head"><Id>{st.id || String(i + 1)}</Id> <strong>{st.title}</strong></div>
            {st.description && <p className="pv-text pv-dim">{st.description}</p>}
            {st.files.length > 0 && <ul className="pv-files">{st.files.map((x, k) => <li key={k}><span className="pv-action">{actionLabel(x.action)}</span> <span className="mono">{x.path}</span></li>)}</ul>}
          </li>
        ))}</ol></>}
        {plan.risks.length > 0 && <><Sub>Risks</Sub><ul className="pv-list">{plan.risks.map((r, i) => (
          <li key={i}><span className="pv-action">{r.severity || 'risk'}</span> <span>{r.description}</span>{r.mitigation && <span className="hint pv-block">{`Mitigation: ${r.mitigation}`}</span>}</li>
        ))}</ul></>}
        {plan.assumptions.length > 0 && <><Sub>Assumptions</Sub><ul className="pv-list">{plan.assumptions.map((a, i) => <li key={i}>{a}</li>)}</ul></>}
      </>}
    </Section>
  );
}

// Section 21: the criteria with their decided state, the score, the violations and the probe. No box of its own: it
// sits in the delivery gate or in the result.
function Evidence({ v }) {
  return (
    <div className="pv-evidence">
      <Sub>Evidence</Sub>
      {v.criteria.length > 0 && (
        <ul className="pv-list" aria-label="Acceptance criteria">
          {v.criteria.map((c) => {
            const more = [c.detail, c.checks].filter(Boolean).join(' · ');
            return (
              <li key={c.id}>
                <Id>{c.id}</Id>{c.text !== c.id && <> <span>{c.text}</span></>}
                <span className="pv-block pv-crit"><span className="pv-crit-state" data-loud={c.loud ? 'true' : undefined}>{c.label}</span>{more && <span className="hint">{` · ${more}`}</span>}</span>
                {c.note && <span className="hint pv-block">{c.note}</span>}
              </li>
            );
          })}
        </ul>
      )}
      {v.score && <p className="pv-text">{v.score}</p>}
      {/* the parts of the score, quiet, where the keyboard and screen readers still reach them */}
      {v.parts && <p className="hint pv-text">{v.parts}</p>}
      {v.rating && <p className="hint pv-text">{v.rating}</p>}
      {v.observeNote && <p className="hint pv-text">observe only - nothing was rejected</p>}
      {v.violations.length > 0 && <>
        <p className="pv-sub">Violations</p><p className="hint pv-text">{v.violationsLead}</p>
        <ul className="pv-list" aria-label="Violations by kind">{v.violations.map((x, i) => <li key={i}><Id>{String(x.count)}</Id> <span>{x.label}</span></li>)}</ul>
      </>}
      {v.probe && <p className="pv-text">{v.probe}</p>}
    </div>
  );
}

// the steps of a parallel wave: one hairline-separated list, no box per lane
function LanesSection({ d }) {
  return (
    <Section name="lanes" title="Implement" aside={`${d.rows.length} steps in parallel`}>
      <ul className="pv-lanes">{d.rows.map((l) => (
        <li key={l.stepId} className="pv-lane" data-state={l.state} data-loud={String(l.loud)}>
          <span className="pv-lane-glyph" aria-hidden="true">{l.glyph}</span>
          <span className="pv-lane-title"><Id>{l.stepId}</Id> <span>{l.title}</span></span>
          <span className="pv-lane-state">{l.label}</span><span className="pv-lane-attempt">{l.attempt}</span>
        </li>
      ))}</ul>
    </Section>
  );
}

function ChecksSection({ d, snap, view }) {
  const failed = d.checks.filter((c) => c.status !== 'passed').length;
  return (
    <Section name="checks" title="Checks" aside={failed ? `${failed} not passed` : 'all passed'}>
      <ul className="pv-checks">{d.checks.map((c) => (
        <li key={c.id} data-status={c.status} data-loud={String(c.required && c.status !== 'passed')}>
          <span className="pv-check-glyph" aria-hidden="true">{CHECK_GLYPH[c.status] ?? '·'}</span>
          <span className="mono pv-check-id">{c.id}</span><span className="pv-check-status">{c.status.replace(/_/g, ' ')}</span>
          <span className="hint">{[c.kind, c.required ? 'required' : 'optional', c.durationS !== null ? `${c.durationS.toFixed(1)} s` : ''].filter(Boolean).join(' · ')}</span>
          {/* a check's output, on demand; it stays open across the redraws of the section */}
          {c.status !== 'passed' && c.outputTail.trim() && (
            <details className="pv-tail" open={snap.openTails.has(c.id)} onToggle={(ev) => view.ui.tail(c.id, ev.currentTarget.open)}>
              <summary data-focus={`tail-${c.id}`}>Output<span className="sr-only">{` of ${c.id}`}</span><CopyButton text={c.outputTail} what={`the output of ${c.id}`} /></summary>
              <pre className="exit-tail" tabIndex={0} aria-label={`Last output of check ${c.id}`}>{revealBidi(c.outputTail)}</pre>
            </details>
          )}
        </li>
      ))}</ul>
    </Section>
  );
}

// A long output under its own line: what it is and a copy button, the text, and the button that opens it in full.
// It stays open across the redraws of its section. text: what is copied, as the run wrote it.
function Output({ name, title, text, lines, snap, view, children, preProps }) {
  const open = snap.openFolds.has(name);
  return (
    <>
      <div className="out-head"><Sub>{title}</Sub><CopyButton text={text} what={`the ${title.toLowerCase()}`} label="Copy" /></div>
      <pre {...preProps} data-clamp={clampOf({ lines, open, limit: OUTPUT_LINES })}>{children}</pre>
      <FoldMore lines={lines} open={open} limit={OUTPUT_LINES} data-focus={`fold-${name}`} onToggle={(on) => view.ui.fold(name, on)} />
    </>
  );
}

// decided: the evidence block shows the criteria
function ReviewSection({ d }) {
  const r = d.review;
  return (
    <Section name="review" title="Review">
      <p className="pv-verdict"><span className="badge" data-tone={r.verdict !== 'approve' ? 'loud' : undefined}>{r.verdict === 'approve' ? 'Approved' : 'Changes requested'}</span>{r.summary && <> <span>{r.summary}</span></>}</p>
      {r.criteria.length > 0 && !d.decided && <><Sub>Criteria</Sub><ul className="pv-list">{r.criteria.map((c) => (
        <li key={c.id}><Id>{c.id}</Id> <span className="pv-action" data-loud={c.status === 'not_met' ? 'true' : undefined}>{c.status.replace(/_/g, ' ')}</span>{c.evidence && <span className="hint pv-block">{c.evidence}</span>}</li>
      ))}</ul></>}
      {r.findings.length > 0 && <><Sub>Findings</Sub><ul className="pv-list">{r.findings.map((f, i) => (
        <li key={i}>
          <span className="pv-action" data-loud={f.severity === 'blocking' || f.severity === 'major' ? 'true' : undefined}>{f.severity}</span> <span className="hint">{f.category}</span>
          {f.path && <> <span className="mono">{f.path}</span></>}
          <span className="pv-block">{f.description}</span>
          {f.suggestion && <span className="hint pv-block">{`Suggestion: ${f.suggestion}`}</span>}
        </li>
      ))}</ul></>}
    </Section>
  );
}

function ChangesSection({ d, snap, view }) {
  const { diff, lines, files, gate, delivery: dl, sourceDir: folder } = d;
  // without a delivery gate, only a succeeded run has the whole change; any other one stopped part way
  const title = !gate && d.status !== 'succeeded' ? 'Changes up to the last passing step' : 'Changes';
  return (
    <Section name="changes" title={title} aside={files.length ? `${files.length} file${files.length === 1 ? '' : 's'}` : ''}>
      {gate ? (
        <Gate gate="delivery" title="Apply the changes to the project?" deciding={snap.deciding} view={view}
          actions={[[`Apply to ${folderName(folder) || 'project'}`, 'approve', true, { title: folder, 'aria-describedby': 'pv-apply-where' }], ['Keep as patch only', 'reject', false]]}>
          <p className="pv-text" id="pv-apply-where">Apply writes these changes into <span className="mono">{folder || 'the project folder'}</span>. Nothing there changes until you choose. Keep as patch only leaves the folder as it is.</p>
          {gate.riskFlags.length > 0 && <RiskFlags flags={gate.riskFlags} />}
          {d.evidence && <Evidence v={d.evidence} />}
        </Gate>
      ) : dl && (dl.applied !== null || dl.conflicts.length > 0) && <>
        <p className="pv-text">{dl.applied === true ? `Applied to ${folder}.` : dl.applied === false ? (d.deliveryMode === 'patch' ? 'Kept as a patch; the project folder was not changed.' : 'Not applied; the project folder was not changed.') : 'Not applied.'}</p>
        {dl.conflicts.length > 0 && <><Sub>Conflicts</Sub><ul className="pv-list">{dl.conflicts.map((c, i) => <li key={i}>{c}</li>)}</ul></>}
      </>}
      {files.length > 0 && <ul className="pv-changed">{files.map((f) => (
        <li key={f.path}><span className="pv-action">{actionLabel(f.action)}</span><span className="mono pv-path">{revealBidi(f.path)}</span><span className="mono hint">{`+${f.added} -${f.removed}`}</span></li>
      ))}</ul>}
      {diff?.loading && !diff.content ? <p className="hint">Loading the diff...</p> : diff?.error ? <p className="hitl-status">{`The diff: ${diff.error}`}</p> : null}
      {lines.length > 0 && <>
        <Output name="diff" title="Diff" text={diff.content} lines={Math.min(lines.length, DIFF_LINES_SHOWN)} snap={snap} view={view}
          preProps={{ className: 'pv-diff', tabIndex: 0, 'data-focus': 'diff', 'aria-label': 'Unified diff' }}>
          {lines.slice(0, DIFF_LINES_SHOWN).map((l, i) => <span key={i} className="dl" data-kind={l.kind}>{revealBidi(l.text) || ' '}</span>)}
        </Output>
        {(lines.length > DIFF_LINES_SHOWN || diff.truncated) && <p className="hint">{`Showing ${Math.min(lines.length, DIFF_LINES_SHOWN)} lines${diff.truncated ? ' of a diff cut at 1 MiB' : ` of ${lines.length}`}. The full diff is in the run folder.`}</p>}
      </>}
    </Section>
  );
}

function ResultSection({ d, snap, view }) {
  const { s, report } = d;
  return (
    <Section name="result" title="Result" aside={RUN_STATUS[s.status].label}>
      {s.failure ? (
        <div className="pv-failure">
          <strong>{`${s.failure.failureClass || 'failure'}${s.failure.code ? ` / ${s.failure.code}` : ''}`}</strong>
          {s.failure.message && <span className="pv-block">{s.failure.message}</span>}
          {s.failure.node && <span className="pv-block pv-dim">{`in ${nodeLabel(s.failure.node)}`}</span>}
        </div>
      ) : s.status === 'rejected' ? <p className="pv-text">The plan was rejected; nothing was implemented.</p>
        : s.status === 'cancelled' ? <p className="pv-text">The run was cancelled. The project folder was not changed by it unless the changes had been applied before.</p>
          : s.status === 'suspended' ? <p className="pv-text">{s.resumable ? 'The run stopped before it finished (the engine or the app went away). Resume continues from the last finished step.' : 'The run stopped before it finished.'}</p> : null}
      {d.evidence && <Evidence v={d.evidence} />}
      {d.limitations.length > 0 && <><Sub>Limitations</Sub><ul className="pv-list">{d.limitations.map((l, i) => <li key={i}>{l}</li>)}</ul></>}
      {report?.loading && !report.content ? <p className="hint">Loading the report...</p> : report?.error ? <p className="hitl-status">{`The report: ${report.error}`}</p> : null}
      {report?.content && (
        <Output name="report" title="Report" text={report.content} lines={countLines(report.content, REPORT_WRAP)} snap={snap} view={view}
          preProps={{ className: 'pv-report', tabIndex: 0, 'data-focus': 'report', 'aria-label': 'Run report' }}>{revealBidi(report.content)}</Output>
      )}
    </Section>
  );
}

// observe: the run records grounding violations instead of rejecting the output
function ActivitySection({ d }) {
  const { events, stderr, observe } = d;
  return (
    <Section name="activity" title="Activity" aside={`${events.length} event${events.length === 1 ? '' : 's'}, newest first`}>
      {events.length > 0 && (
        <ol className="pv-events" tabIndex={0} data-focus="events" aria-label="Engine events, newest first">
          {events.slice(-EVENTS_SHOWN).reverse().map((ev) => {
            const said = [nodeLabel(ev.node), eventText(ev, { observe })].filter(Boolean).join(' · ');
            const type = ev.type.replace(/_/g, ' ');
            return (
              <li key={ev.seq} className="pv-event" data-loud={eventLoud(ev, { observe }) ? 'true' : undefined}>
                <span className="mono pv-ev-time">{formatWhen(ev.ts)}</span><span className="mono pv-ev-type" title={type}>{type}</span>
                <span className="pv-ev-text">{ev.lane ? <><span className="mono pv-ev-lane">{ev.lane}</span><span>{said}</span></> : said}</span>
              </li>
            );
          })}
        </ol>
      )}
      {stderr.trim() && (
        <details className="pv-stderr">
          <summary>Engine output<CopyButton text={stderr} what="the engine output" /></summary>
          <pre className="exit-tail">{stderr}</pre>
        </details>
      )}
    </Section>
  );
}

const SECTIONS = { lanes: LanesSection, plan: PlanSection, checks: ChecksSection, review: ReviewSection, changes: ChangesSection, result: ResultSection };

// The run line figures. The sandbox fragment carries the engine's whole sentence as its title; when the fragment
// shortens it, the sentence is also said once in a quiet line below, where keyboard and screen readers reach it.
function Meta({ line }) {
  const sb = line.sandbox;
  return (
    <span className="pv-meta" id="pv-meta">
      {line.parts.map((p, i) => <Fragment key={i}>{i > 0 && ' · '}{i === sb?.at && sb.full ? <span title={sb.full}>{p}</span> : p}</Fragment>)}
      {sb?.more && <> <span className="hint pv-block">{sb.full}</span></>}
    </span>
  );
}

// view: pipeline-view.js; boards: activity-store.js (the live board and usage of the run on screen)
export function PipelineView({ view, boards, onStart }) {
  const s = useStore(view);
  const b = useStore(boards);
  const sections = useRef(null);
  const msg = useRef(null);
  const r = useRef({ section: null }).current;
  // a decided gate leaves its section with the focus that was on it: the section's heading takes it, not the page
  r.section = document.activeElement?.closest?.('[data-section]')?.dataset.section ?? null;
  useLayoutEffect(() => {
    const was = r.section;
    if (was && sections.current && !sections.current.contains(document.activeElement)) {
      (document.getElementById(`pv-h-${was}`) ?? sections.current.querySelector('[data-heading="true"]'))?.focus();
    }
  });
  useEffect(() => {
    const f = s.focus;
    if (!f?.seq) return;
    if (f.to === 'pv-msg') msg.current?.focus();
    else if (f.gate) sections.current?.querySelector(`[data-gate="${f.gate}"] [data-focus="gate-status"]`)?.focus();
    else if (f.to === 'review') {
      // "Review and decide": the gate that waits, with its controls next in the tab order
      const to = sections.current?.querySelector('[data-focus="gate-title"]') ?? sections.current?.querySelector('[data-heading="true"]') ?? msg.current;
      to?.focus();
      to?.scrollIntoView?.({ block: 'center' });
    }
  }, [s.focus?.seq]);
  if (!s.shown) return <section className="pview" id="pipeline-view" hidden aria-labelledby="pv-title"><h2 className="sr-only" id="pv-title">Pipeline run</h2></section>;
  const line = s.line;
  const live = b.rv && b.engine === 'pipeline' ? b.rv : null;
  return (
    <section className="pview" id="pipeline-view" aria-labelledby="pv-title">
      <h2 className="sr-only" id="pv-title">Pipeline run</h2>
      <div className="pv-head">
        <div className="pv-line">
          <span className="pill badge" id="pv-status" data-status={line.status} data-tone={s.tone} data-loud={String(line.loud)} hidden={!s.status}>
            <span className="pill-glyph" aria-hidden="true">{line.glyph}</span><span className="pill-text">{line.label}</span>
          </span>
          <Meta line={line} />
        </div>
        <div className="pv-controls">
          <div className="thread-runs pv-runs" id="pv-runs" data-choices={String(s.choices.length)}>
            <label className="field-label" htmlFor="pv-run">Run</label>
            <select id="pv-run" value={s.current} onChange={(ev) => view.pick(ev.target.value)}>
              {s.choices.map((c) => <option key={c.value} value={c.value} title={c.title}>{c.text}</option>)}
            </select>
          </div>
          <button type="button" className="btn btn-small" id="pv-resume" hidden={!s.resume.shown} disabled={s.resume.busy} onClick={() => view.resume()}>{s.resume.label}</button>
          <button type="button" className="btn btn-small" id="pv-cancel" aria-haspopup="dialog" hidden={!s.cancel.shown} disabled={s.cancel.busy} onClick={() => view.cancel()}>{s.cancel.label}</button>
        </div>
      </div>
      <p className="sr-only" id="pv-announce" role="status" aria-live="polite">{s.announce}</p>
      <p className="hitl-status pv-msg" id="pv-msg" tabIndex={-1} data-tone={s.msg.tone} ref={msg}>{s.msg.text}</p>
      <ol className="pv-stepper" id="pv-stepper" aria-label="Phases" hidden={!s.steps}>
        {(s.steps ?? []).map((p, i) => (
          <li key={i} className="pv-step" data-state={p.state} aria-current={['current', 'waiting', 'stopped', 'failed'].includes(p.state) ? 'step' : undefined}>
            <span className="pv-step-glyph" aria-hidden="true">{STEP_GLYPH[p.state]}</span><span className="pv-step-label">{`${i + 1} ${p.label}`}</span><span className="sr-only">{`, ${STEP_WORD[p.state]}`}</span>
          </li>
        ))}
      </ol>
      <p className="thread-empty pv-empty" id="pv-empty" hidden={!s.empty}><strong id="pv-empty-title">No pipeline run in this chat yet.</strong> <button type="button" className="btn btn-small" id="pv-start" aria-haspopup="dialog" onClick={() => onStart()}>Start a run</button></p>
      <div className="pv-live" id="pv-live" hidden={!live?.runId}>
        <section className="section board-panel" aria-labelledby="pv-h-board">
          <header className="section-head"><h3 className="pv-h" id="pv-h-board">Board</h3><span className="section-aside" id="pv-board-aside" title={b.summary}>{b.summary}</span></header>
          <div className="board" id="pv-board">{live && <Board b={live.board} name="pv-board" />}</div>
        </section>
        <section className="section usage-panel" aria-labelledby="pv-h-usage">
          <header className="section-head"><h3 className="pv-h" id="pv-h-usage">Cost and usage</h3></header>
          <div id="pv-usage">{live && <UsageChart usage={live.usage} live={live.live} table height={180} id="pv-usage" />}</div>
        </section>
      </div>
      <div className="pv-body" id="pv-body">
        <div className="pv-sections" id="pv-sections" ref={sections}>
          {s.sections.map(([name, d]) => { const Part = SECTIONS[name]; return <Part key={name} d={d} snap={s} view={view} />; })}
        </div>
        <div className="pv-side" id="pv-side" hidden={!s.side}>{s.side && <ActivitySection d={s.side} />}</div>
      </div>
    </section>
  );
}

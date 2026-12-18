// The main area of a pipeline chat (.enma/pipeline-contract.md section 10), drawn from public/js/pipeline-view.js:
// the run line, the phase stepper, the live board and usage, and the Plan, Checks, Review, Changes, Result and
// Activity sections, each only once it has something to show. Plans, diffs, reports and events quote the repository
// and the models: all of it is text.
import { Dictation } from '../shared/dictation.jsx';
import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { OUTPUT_LINES, REPORT_WRAP } from '/js/pipeline-view.js';
import { actionLabel, eventText, revealBidi, folderName, eventLoud, nodeLabel, DIFF_LINES_SHOWN, COMMENT_MAX } from '/js/pipeline-model.js';
import { countLines } from '/js/long-text.js';
import { formatWhen, formatDuration } from '/js/format.js';
import { useStore } from '../use-store.js';
import { CopyButton, RichText } from '../shared/text.jsx';
import { FoldMore, clampOf } from '../shared/fold.jsx';
import { Board } from '../shared/board.jsx';
import { RunUsage, usageNote } from './run-usage.jsx';
import { Gate, Evidence, DeliveryReview } from './review.jsx';
import { RunModules } from './run-modules.jsx';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VStack } from '@astryxdesign/core/VStack';

const STEP_GLYPH = { done: '✓', current: '●', waiting: '■', stopped: '–', failed: '✕', pending: '○' };
const STEP_WORD = { done: 'done', current: 'in progress', waiting: 'waiting for you', stopped: 'stopped here', failed: 'failed here', pending: 'not reached' };
const CHECK_GLYPH = { passed: '✓', failed: '✕', timed_out: '✕', error: '!' };

function Section({ name, title, aside = '', children, folded }) {
  if (folded) return children;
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

function PlanComment({ snap, view }) {
  const sent = snap.deciding?.gate === 'plan' && !snap.deciding.error;
  return (
      <div className="field">
        <label htmlFor="pv-plan-comment">Comment <span className="hint">optional, kept with the decision</span></label>
        <textarea className="pv-comment" id="pv-plan-comment" rows={2} maxLength={COMMENT_MAX} data-focus="plan-comment" disabled={sent || snap.decisionBlocked}
          defaultValue={snap.comment} onInput={(ev) => view.ui.comment(ev.target.value)} />
        {/* dictation.js fills it in once it is on the page */}
        <Dictation target="pv-plan-comment" owner={snap.current} />
      </div>
  );
}

function PlanBody({ d }) {
  const { plan } = d;
  if (!plan) return d.planError ? null : <p className="hint">Loading the plan…</p>;
  return (
    <>
        {plan.summary && <p className="pv-text">{plan.summary}</p>}
        {plan.criteria.length > 0 && <><Sub>Acceptance criteria</Sub><ul className="pv-list">{plan.criteria.map((c) => (
          <li key={c.id}><Id>{c.id}</Id> <span>{c.text}</span>{c.verifiedBy && <> <span className="hint">{c.checks?.length ? `· ${c.checks.length > 1 ? 'checks' : 'check'} ${c.checks.join(', ')}` : `· verified by ${c.verifiedBy}`}</span></>}</li>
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
    </>
  );
}

function PlanSection({ folded, d, snap, view }) {
  const { plan, gate } = d;
  return (
    <Section folded={folded} name="plan" title="Plan" aside={plan ? countOf(plan.steps.length, 'step') : ''}>
      {gate ? (
        <Gate key={gate.digest} gate="plan" shown={{ runId: snap.current, digest: gate.digest }} deciding={snap.deciding} view={view}
          title={gate.revision > 0 ? `Approve revised plan ${gate.revision}?` : 'Approve this plan?'}
          flags={gate.riskFlags} failure={d.failure} blocked={snap.decisionBlocked}
          actions={[['Approve plan', 'approve', true, d.canApprove ? {} : { disabled: true }], ['Reject plan', 'reject', false]]}
          footer={<PlanComment snap={snap} view={view} />}>
          {d.planError && <p className="pv-review-note" role="status">{d.planError}</p>}
          {d.planMasked && <p className="pv-review-note">Some plan text is hidden because it matches a credential.</p>}
          {gate.revision > 0 && gate.replanReason && <p className="pv-text pv-reason">{`Why: ${gate.replanReason}`}</p>}
          <PlanBody d={d} />
        </Gate>
      ) : <>
        {d.planMasked && <p className="pv-review-note">Some plan text is hidden because it matches a credential.</p>}
        <PlanBody d={d} />
      </>}
    </Section>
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

function ChecksSection({ folded, d, snap, view }) {
  const failed = d.checks.filter((c) => c.status !== 'passed').length;
  return (
    <Section folded={folded} name="checks" title="Checks" aside={failed ? `${failed} not passed` : 'all passed'}>
      <ul className="pv-checks">{d.checks.map((c) => (
        <li key={c.id} data-status={c.status} data-loud={String(c.required && c.status !== 'passed')}>
          <span className="pv-check-glyph" aria-hidden="true">{CHECK_GLYPH[c.status] ?? '·'}</span>
          <span className="mono pv-check-id">{c.id}</span><span className="pv-check-status">{c.status.replace(/_/g, ' ')}</span>
          <span className="hint">{[c.kind, c.required ? 'required' : 'optional', c.durationS !== null ? `${c.durationS.toFixed(1)} s` : ''].filter(Boolean).join(' · ')}</span>
          {(c.baselineUnchanged || c.batchModifiedTracked || c.logTruncated) && (
            <small className="pv-check-note">{[c.baselineUnchanged && 'Also failed before the change',
              c.logTruncated && 'Log truncated', c.batchModifiedTracked && 'Checks changed tracked files'].filter(Boolean).join(' · ')}</small>
          )}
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
function Output({ name, title, text, lines, snap, view, children, preProps, preview = false }) {
  const open = snap.openFolds.has(name);
  return (
    <>
      <div className="out-head"><Sub>{title}</Sub><CopyButton text={text} what={preview ? 'the visible preview' : `the ${title.toLowerCase()}`} label={preview ? 'Copy preview' : 'Copy'} /></div>
      <pre {...preProps} data-clamp={clampOf({ lines, open, limit: OUTPUT_LINES })}>{children}</pre>
      <FoldMore lines={lines} open={open} limit={OUTPUT_LINES} data-focus={`fold-${name}`} onToggle={(on) => view.ui.fold(name, on)} />
    </>
  );
}

// decided: the evidence block shows the criteria
function ReviewSection({ folded, d }) {
  const r = d.review;
  return (
    <Section folded={folded} name="review" title="Review">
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

const DiffRows = memo(function DiffRows({ lines }) {
  return lines.slice(0, DIFF_LINES_SHOWN).map((l, i) => <span key={i} className="dl" data-kind={l.kind}>{revealBidi(l.text) || ' '}</span>);
});

function FileRows({ rows }) {
  return (
    <ul className="pv-changed">{rows.map((f) => (
        <li key={f.path}><span className="pv-action">{actionLabel(f.action)}</span><span className="mono pv-path">{revealBidi(f.path)}</span><span className="mono hint">{`+${f.added} -${f.removed}`}</span></li>
      ))}</ul>
  );
}

function Patch({ d, snap, view }) {
  const { diff, lines, files, gate } = d;
  return (
    <>
      {files.length > 0 && <FileRows rows={files.slice(0, 8)} />}
      {files.length > 8 && <details className="pv-extra-files">
        <summary>Show {files.length - 8} more files</summary>
        <FileRows rows={files.slice(8)} />
      </details>}
      {!gate && diff?.loading && !diff.content ? <p className="hint">Loading the diff...</p> : diff?.error ? <>
        <p className="hitl-status">{`The diff: ${diff.error}`}</p>
        <button type="button" className="btn btn-small" onClick={view.retryChanges}>Retry diff</button>
      </> : null}
      {lines.length > 0 && <>
        <Output name="diff" title="Diff" text={diff.content} preview={diff.masked || diff.truncated} lines={Math.min(lines.length, DIFF_LINES_SHOWN)} snap={snap} view={view}
          preProps={{ className: 'pv-diff', tabIndex: 0, 'data-focus': 'diff', 'aria-label': 'Unified diff' }}>
          <DiffRows lines={lines} />
        </Output>
        {(lines.length > DIFF_LINES_SHOWN || diff.truncated) && <p className="hint">{`Showing ${Math.min(lines.length, DIFF_LINES_SHOWN)} lines${diff.truncated ? ' of a diff cut at 1 MiB' : ` of ${lines.length}`}. The full diff is in the run folder.`}</p>}
      </>}
    </>
  );
}

function Destination({ folder }) {
  return (
    <p id="pv-apply-where">
      <strong>Apply writes to</strong> <bdi>{folder || 'the project folder'}</bdi>
      <small>Keep as patch only leaves the folder unchanged.</small>
    </p>
  );
}

function ChangesSection({ folded, d, snap, view }) {
  const { diff, files, gate, delivery: dl, sourceDir: folder } = d;
  const title = !gate && d.status !== 'succeeded' ? 'Changes up to the last passing step' : 'Changes';
  const patch = <Patch d={d} snap={snap} view={view} />;
  return (
    <Section folded={folded} name="changes" title={title} aside={files.length ? countOf(files.length, 'file') : ''}>
      {gate ? (
        <Gate key={gate.digest} gate="delivery" shown={{ runId: snap.current, digest: gate.digest }} title={d.simulated ? 'Apply changes to the sample folder?' : 'Apply the changes to the project?'} deciding={snap.deciding} view={view}
          flags={gate.riskFlags} failure={d.failure} blocked={snap.decisionBlocked}
          target={folder && <p className="pv-target">Destination <bdi title={folder}>{folderName(folder) || folder}</bdi></p>}
          actions={[[`Apply to ${folderName(folder) || 'project'}`, 'approve', true, { title: folder, 'aria-describedby': 'pv-apply-where', ...(!d.canApprove ? { disabled: true } : {}) }], ['Keep as patch only', 'reject', false]]}
          footer={<Destination folder={folder} />}>
          {diff?.loading && <p className="hint" role="status">Verifying the patch…</p>}
          {diff?.error && <p className="pv-review-note">Apply is unavailable until Scranton can verify the patch.</p>}
          {diff?.masked && <p className="pv-review-note">Some text is hidden because it matches a credential. The original patch is unchanged.</p>}
          {diff?.truncated && <p className="pv-review-note">The preview is limited to the first MiB. Apply uses the full patch.</p>}
          <DeliveryReview v={d.evidence}>{patch}</DeliveryReview>
        </Gate>
      ) : <>
        {dl && (dl.applied !== null || dl.conflicts.length > 0) && <>
          <p className="pv-text">{dl.applied === true ? `Applied to ${folder}.` : dl.applied === false ? (d.deliveryMode === 'patch' ? 'Kept as a patch; the project folder was not changed.' : 'Not applied; the project folder was not changed.') : 'Not applied.'}</p>
          {dl.conflicts.length > 0 && <><Sub>Conflicts</Sub><ul className="pv-list">{dl.conflicts.map((c, i) => <li key={i}>{c}</li>)}</ul></>}
        </>}
        {!gate && diff?.masked && <p className="pv-review-note">Some patch text is hidden because it matches a credential.</p>}
        {patch}
      </>}
    </Section>
  );
}

function ResultSection({ d, openChanges }) {
  const { s, reply, report } = d;
  const answer = reply?.text?.trim();
  const summary = !answer && s.status === 'succeeded' && !s.failure;
  return (
    <Section name="result" title={s.failure ? 'Failure' : reply?.kind === 'answer' ? 'Answer' : 'Result'}>
      {s.failure ? (
        <div className="pv-failure">
          <strong>{`${s.failure.failureClass || 'failure'}${s.failure.code ? ` / ${s.failure.code}` : ''}`}</strong>
          {s.failure.message && <span className="pv-block">{s.failure.message}</span>}
          {s.failure.node && <span className="pv-block pv-dim">{`in ${nodeLabel(s.failure.node)}`}</span>}
        </div>
      ) : s.status === 'rejected' ? <p className="pv-text">The plan was rejected; nothing was implemented.</p>
        : s.status === 'cancelled' ? <p className="pv-text">The run was cancelled. The project folder was not changed by it unless the changes had been applied before.</p>
          : s.status === 'suspended' ? <p className="pv-text">{s.resumable ? 'The run stopped before it finished (the engine or the app went away). Resume continues from the last finished step.' : 'The run stopped before it finished.'}</p> : null}
      {answer && (
        <VStack gap={2} className="md pv-answer copy-host">
          <CopyButton text={reply.text} what="the reply" />
          <RichText text={revealBidi(reply.text)} />
          {reply.truncated && <p className="hint">The reply was shortened.</p>}
        </VStack>
      )}
      {summary && <p className="pv-text">{s.delivery?.applied ? 'Changes applied.' : 'Run completed.'}</p>}
      {openChanges && <HStack><Button size="sm" label="Review changes" onClick={openChanges} /></HStack>}
      {d.evidence && <Evidence v={d.evidence} />}
      {report?.loading ? <p className="hint">{report.content ? 'Refreshing the report…' : 'Loading the report...'}</p> : report?.error ? <p className="hitl-status">{`The report: ${report.error}`}</p> : null}
    </Section>
  );
}

const EVENT_BATCH = 40;

// Keep the reader's rows still when polling updates the rolling event buffer.
function ActivitySection({ events, observe }) {
  const [filter, setFilter] = useState('');
  const [limit, setLimit] = useState(EVENT_BATCH);
  const [paused, setPaused] = useState(null);
  const list = useRef(null);
  const latest = paused?.at(-1)?.seq;
  const backlog = paused ? events.filter(ev => ev.seq > latest).length : 0;
  const follow = () => {
    if (list.current) list.current.scrollTop = 0;
    setPaused(null);
  };
  const query = filter.toLowerCase().trim();
  const source = paused ?? events;
  const entries = useMemo(() => source.slice().reverse().map(ev => ({
    ev, type: ev.type.replace(/_/g, ' '),
    said: [nodeLabel(ev.node), eventText(ev, { observe })].filter(Boolean).join(' · '),
  })), [source, observe]);
  const rows = query ? entries.filter(({ ev, type, said }) => [ev.lane, type, said].join(' ').toLowerCase().includes(query)) : entries;
  return (
    <>
      <HStack gap={2} vAlign="center" className="pv-filter">
        <TextInput id="pv-filter" label="Filter activity" isLabelHidden placeholder="Filter events…" value={filter}
          onChange={v => { setFilter(v); setLimit(EVENT_BATCH); follow(); }} />
        {backlog > 0 && <Button label={backlog + ' new'} size="sm" onClick={follow} />}
      </HStack>
      <ol className="pv-events" tabIndex={0} data-focus="events" aria-label="Engine events, newest first" ref={list}
        onScroll={e => { const atTop = e.currentTarget.scrollTop < 4; setPaused(prev => atTop ? null : prev ?? events); }}>
        {rows.slice(0, limit).map(({ ev, said, type }, index) => {
          const previous = rows[index - 1]?.ev;
          const group = ev.lane || ev.node;
          return (
            <li key={ev.seq} className="pv-event" data-group={group && group !== (previous?.lane || previous?.node) ? group : undefined} data-loud={eventLoud(ev, { observe }) ? 'true' : undefined}>
              <time className="mono pv-ev-time" dateTime={ev.ts || undefined}>{ev.ts ? formatWhen(ev.ts) : ''}</time><span className="mono pv-ev-type" title={type}>{type}</span>
              <span className="pv-ev-text">{ev.lane ? <><span className="mono pv-ev-lane">{ev.lane}</span><span>{said}</span></> : said}</span>
            </li>
          );
        })}
        {!rows.length && <li className="hint">{backlog ? 'Jump to the latest events to continue.' : 'No matching events'}</li>}
      </ol>
      {rows.length > limit && <Button size="sm" variant="ghost" label={`Show older events (${rows.length - limit})`} onClick={() => setLimit(n => n + EVENT_BATCH)} />}
    </>
  );
}

const SECTIONS = { lanes: LanesSection, plan: PlanSection, checks: ChecksSection, review: ReviewSection, changes: ChangesSection, result: ResultSection };

const countOf = (n, label) => n + ' ' + label + (n === 1 ? '' : 's');

function RunInfo({ s }) {
  const fields = [
    ['Run ID', s.current], ['Task', s.task], ['Folder', s.source],
    ['Started', s.started && formatWhen(s.started)], ['Finished', s.ended && formatWhen(s.ended)],
    ['Environment', s.sandbox?.isolation || s.sandbox?.mode],
    ['Delivery mode', s.deliveryMode === 'patch' ? 'Patch only' : 'Apply'],
  ];
  return (
    <dl className="pv-info">
      {fields.filter(([, value]) => value).map(([label, value]) => (
        <Fragment key={label}><dt>{label}</dt><dd>{revealBidi(value)}</dd></Fragment>
      ))}
    </dl>
  );
}

function AgentDetails({ agents }) {
  return (
    <ul className="pv-agents">
      {agents.map(a => (
        <li key={a.id}>
          <strong>{a.name}</strong> <small>{a.role}</small>
          <p>{a.line}</p>
          {a.text?.body && <p className="pv-text">{a.text.cut ? '…' : ''}{revealBidi(a.text.body)}</p>}
          {a.files.map(f => <p className="hint" key={f.path}>{revealBidi(f.path)}</p>)}
        </li>
      ))}
    </ul>
  );
}

// Decisions, failures and exceptions stay above the customizable part, including
// the evidence and file list of a delivery decision.
function foldable(name, d) {
  if (d.gate) return null;
  switch (name) {
    case 'plan': return { title: 'Plan', note: countOf(d.plan.steps.length, 'step') };
    case 'checks': return d.checks.every(c => c.status === 'passed' && !c.batchModifiedTracked && !c.logTruncated) ? { title: 'Checks', note: d.checks.length + ' passed' } : null;
    case 'review': return d.review.verdict === 'approve' && !d.review.findings.length ? { title: 'Review', note: 'Approved' } : null;
    case 'changes': return d.status === 'succeeded' && !d.delivery?.conflicts?.length && !d.diff?.error && !d.diff?.loading
      ? { title: 'Changes', note: [d.delivery?.applied ? 'Applied' : d.delivery?.applied === false ? 'Not applied' : '',
          d.files.length && countOf(d.files.length, 'file')].filter(Boolean).join(' · ') } : null;
    default: return null;
  }
}

function runSections({ s, b, live, view, openChanges }) {
  const pinned = [];
  const items = [];
  const changes = s.sections.find(([name]) => name === 'changes')?.[1];
  const result = s.sections.find(([name]) => name === 'result')?.[1];
  const direct = result?.reply?.kind === 'answer' && !result.s.progress.stepCount;
  const rank = ([name, d]) => d.gate ? 0 : name === 'result' ? 1 : name === 'checks' && s.ended ? 2 : 3;
  for (const [name, data] of [...s.sections].sort((a, b) => rank(a) - rank(b))) {
    const Part = SECTIONS[name];
    const module = foldable(name, data);
    if (module) {
      items.push({ name, ...module, content: <Part folded d={data} snap={s} view={view} /> });
      continue;
    }
    let d = data;
    if (name === 'result') {
      const { evidence, report, limitations } = data;
      if (evidence && !evidence.violations.length && !evidence.criteria.some(c => c.loud) && !data.s.failure) {
        items.push({ name: 'evidence', title: 'Evidence', note: evidence.criteria.length ? String(evidence.criteria.length) : '',
          content: <Evidence v={evidence} folded /> });
        d = { ...data, evidence: null };
      }
      if (limitations.length) items.push({ name: 'limitations', title: 'Limitations', note: String(limitations.length),
        content: <ul className="pv-list">{limitations.map((l, i) => <li key={i}>{l}</li>)}</ul> });
      if (report?.content) items.push({
        name: 'report', title: 'Report', note: countOf(report.content.trimEnd().split('\n').length, 'line'),
        content: (
          <Output name="report" title="Report" text={report.content} lines={countLines(report.content, REPORT_WRAP)} snap={s} view={view}
            preProps={{ className: 'pv-report', tabIndex: 0, 'data-focus': 'report', 'aria-label': 'Run report' }}>{revealBidi(report.content)}</Output>
        ),
      });
    }
    pinned.push(<Part key={name} d={d} snap={s} view={view} openChanges={changes?.diff?.content ? openChanges : null} />);
  }
  const hasBoard = live?.board?.total > 0;
  const phases = (s.steps ?? []).filter(p => !['done', 'pending'].includes(p.state) || s.phases.has(p.id));
  const work = !direct && live && (hasBoard || phases.length > 0);
  if (work) items.push({
    name: 'work', title: 'Work', note: hasBoard ? b.summary : phases.at(-1)?.label, initial: live.live,
    content: (
      <div className="pv-live" id="pv-live" hidden={!live?.runId}>
        <ol className="pv-stepper" id="pv-stepper" aria-label="Phases" hidden={!phases.length}>
          {phases.map(p => (
            <li key={p.id} className="pv-step" data-state={p.state} aria-current={['current', 'waiting', 'stopped', 'failed'].includes(p.state) ? 'step' : undefined}>
              <span className="pv-step-glyph" aria-hidden="true">{STEP_GLYPH[p.state]}</span><span className="pv-step-label">{p.label}</span><span className="sr-only">{', ' + STEP_WORD[p.state]}</span>
            </li>
          ))}
        </ol>
        {hasBoard && <div className="board" id="pv-board"><Board b={live.board} name="pv-board" /></div>}
      </div>
    ),
  });
  const agents = live?.agents?.filter(a => a.status !== 'idle' || a.files.length);
  if (agents?.length) items.push({ name: 'agents', title: 'Agents', note: agents.map(a => a.name).join(' · '), content: <AgentDetails agents={agents} /> });
  if (s.side?.events.length) items.push({ name: 'activity', title: 'Activity', note: countOf(s.side.events.length, 'event') + ', newest first',
    content: <ActivitySection events={s.side.events} observe={s.side.observe} /> });
  if (s.side?.stderr.trim()) items.push({ name: 'output', title: 'Engine output', initial: Boolean(result?.s.failure),
    content: <><CopyButton text={s.side.stderr} what="the engine output" /><pre className="exit-tail">{s.side.stderr}</pre></> });
  const usage = live?.usage;
  if (usage && (usage.run.calls || usage.run.tokens || usage.run.cost > 0 || usage.budget?.pending || usage.chat?.tokens)) {
    items.push({ name: 'usage', title: 'Usage', note: usageNote(usage), content: <RunUsage id="pv-usage" usage={usage} live={live.live} /> });
  }
  if (s.status) items.push({ name: 'info', title: 'Run info', note: s.started && formatWhen(s.started), content: <RunInfo s={s} /> });
  return { pinned, items, work, count: changes?.files?.length || changes?.delivery?.files };
}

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
export function PipelineView({ view, boards, onStart, openChanges }) {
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
      // Land on the question. The next Tab reaches the shortcut to its decision.
      const to = sections.current?.querySelector('[data-focus="gate-title"]') ?? sections.current?.querySelector('[data-heading="true"]') ?? msg.current;
      to?.focus();
      to?.scrollIntoView?.({ block: 'start' });
    }
  }, [s.focus?.seq]);
  if (!s.shown) return <section className="pview" id="pipeline-view" hidden aria-labelledby="pv-title"><h2 className="sr-only" id="pv-title">Pipeline run</h2></section>;
  const line = s.line;
  const live = b.rv?.runId === s.current && b.engine === 'pipeline' ? b.rv : null;
  const elapsed = Date.parse(s.ended) - Date.parse(s.started);
  const { pinned, items, work, count } = runSections({ s, b, live, view, openChanges });
  const current = s.choices.find(c => c.value === s.current);
  const active = line.status === 'running' ? live?.agents?.filter(a => a.live).map(a => a.name) : null;
  return (
    <section className="pview" id="pipeline-view" aria-labelledby="pv-title">
      <h2 className="sr-only" id="pv-title">Pipeline run</h2>
      <div className="pv-head">
        <div className="pv-line">
          <div className="pv-runs" id="pv-runs" data-choices={String(s.choices.length)}>
            <label htmlFor="pv-run">{current?.text.split(' · ')[0] || 'Run'}</label>
            <select id="pv-run" aria-label="Select run" title={current?.text} value={s.current} onChange={(ev) => view.pick(ev.target.value)}>
              {s.choices.map((c) => <option key={c.value} value={c.value} title={c.title}>{c.text}</option>)}
            </select>
          </div>
          {s.task && <strong id="pv-task" title={s.task}>{s.task}</strong>}
        </div>
        <HStack gap={2} vAlign="center" wrap="wrap" className="pv-state">
          <span className="pill badge" id="pv-status" data-status={line.status} data-tone={s.tone} data-loud={String(line.loud)} hidden={!s.status}>
            <span className="pill-glyph" aria-hidden="true">{line.glyph}</span><span className="pill-text">{line.label}</span>
          </span>
          {count > 0 && <small>{count} {count === 1 ? 'file' : 'files'}</small>}
          {Number.isFinite(elapsed) && elapsed >= 0 && <time className="pv-time" title={formatWhen(s.started)}>{formatDuration(elapsed)}</time>}
        </HStack>
        <div className="pv-controls">
          <button type="button" className="btn btn-small" id="pv-resume" hidden={!s.resume.shown} disabled={s.resume.busy} onClick={() => view.resume()}>{s.resume.label}</button>
          <button type="button" className="btn btn-small" id="pv-cancel" aria-haspopup="dialog" hidden={!s.cancel.shown} disabled={s.cancel.busy} onClick={() => view.cancel()}>{s.cancel.label}</button>
        </div>
      </div>
      <Meta line={line} />
      <p className="sr-only" id="pv-announce" role="status" aria-live="polite">{s.announce}</p>
      <p className="hitl-status pv-msg" id="pv-msg" tabIndex={-1} data-tone={s.msg.tone} ref={msg}>{s.msg.text}</p>
      {active?.length > 0 && <p className="pv-inflight">Working · {active.join(' · ')}</p>}
      <p className="thread-empty pv-empty" id="pv-empty" hidden={!s.empty}><strong id="pv-empty-title">No pipeline run in this chat yet.</strong> <button type="button" className="btn btn-small" id="pv-start" aria-haspopup="dialog" onClick={() => onStart()}>Start a run</button></p>
      <div className="pv-body" id="pv-body" key={s.current}>
        <div className="pv-sections" id="pv-sections" ref={sections}>
          {pinned}
          <RunModules run={s.current} items={items} />
          {!work && <ol id="pv-stepper" hidden />}
          {!s.side?.events.length && <section id="pv-side" hidden />}
        </div>
      </div>
    </section>
  );
}

// The Dreams drawer of a project (.enma/dreaming-contract.md): the state of local consolidation and its actions,
// model reflection with a proposal to review, the settings, and the phases, memory, candidates, retry replay, diary
// and limitations. Rendered from dreaming-store.js, whose snapshot already holds every list as plain text; model
// text is only ever a text child here.
import { useEffect } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { Divider } from '@astryxdesign/core/Divider';
import { Drawer, DrawerHeader } from '@astryxdesign/core/Drawer';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { Layout, LayoutContent, LayoutFooter } from '@astryxdesign/core/Layout';
import { Selector } from '@astryxdesign/core/Selector';
import { Table } from '@astryxdesign/core/Table';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Token } from '@astryxdesign/core/Token';
import { VStack } from '@astryxdesign/core/VStack';
import { StatusLine } from '../status-line.jsx';
import { useStore } from '../use-store.js';

const ERROR = { color: 'var(--color-text-error)' };
// a Selector shows its placeholder for an empty value; "No model chosen" is the empty choice
const NONE = '__none';
const toSelector = (options) => options.map((o) => (o.type === 'section' ? { ...o, options: toSelector(o.options) } : { ...o, value: o.value || NONE }));
const fromSelector = (v) => (v === NONE || v == null ? '' : v);
// the state badges: quiet or loud as dreaming.js says, and the status tones only for what they mean
const VARIANT = { loud: 'warning', busy: 'info', on: 'success', error: 'error' };
const control = (id) => {
  const el = document.getElementById(id);
  return el?.matches('input, button') ? el : el?.querySelector('input, button') ?? el;
};
const FOCUS = { close: () => document.querySelector('#dreams-dialog [data-close]'), status: () => document.getElementById('dreams-status') };

function Section({ id, title, hint, children }) {
  return (
    <VStack gap={2} as="section" aria-labelledby={`${id}-title`}>
      <Heading level={3}><span id={`${id}-title`}>{title}</span>{hint && <Text type="supporting"> {hint}</Text>}</Heading>
      {children}
    </VStack>
  );
}

const Lines = ({ id, label, items }) => (items.length ? (
  <VStack gap={1} as="ul" id={id} aria-label={label}>
    {items.map((t) => <Text key={t} as="li" type="supporting" display="block">{t}</Text>)}
  </VStack>
) : null);

function Sources({ sources }) {
  return (
    <VStack gap={0.5} as="ul" aria-label="Sources">
      {sources.length ? sources.map((s) => <Text key={s.text} as="li" type="code" display="block" title={s.title}>{s.text}</Text>)
        : <Text as="li" type="supporting">No source reported</Text>}
    </VStack>
  );
}

function Quotes({ quotes }) {
  return (
    <VStack gap={2} as="ul" aria-label="Quoted evidence">
      {quotes.map((q, i) => (
        <VStack gap={1} as="li" key={i} data-role={q.role}>
          <HStack><Token size="sm" label={q.label} /></HStack>
          <Text as="div" display="block" style={{ whiteSpace: 'pre-wrap', borderInlineStart: '2px solid var(--color-border-emphasized)', paddingInlineStart: 'var(--spacing-2)' }}>{q.quote}</Text>
          {q.meta && <Text type="code" display="block" title={q.title || undefined}>{q.meta}</Text>}
        </VStack>
      ))}
    </VStack>
  );
}

function NoteSide({ side }) {
  return (
    <VStack gap={1} style={{ flex: '1 1 14rem', minWidth: 0 }}>
      <Text type="label">{side.label}</Text>
      {side.notes.length ? side.notes.map((n, i) => (
        <VStack gap={0.5} key={i}>
          {n.head && <Text weight="semibold">{n.head}</Text>}
          {n.text && <Text display="block" style={{ whiteSpace: 'pre-wrap' }}>{n.text}</Text>}
        </VStack>
      )) : <Text type="supporting">{side.empty}</Text>}
    </VStack>
  );
}

function Proposal({ p, store }) {
  return (
    <VStack gap={3} id="dreams-proposal" role="region" aria-labelledby="dreams-proposal-title">
      <Heading level={4}><span id="dreams-proposal-title">Pending proposal</span> <Text type="supporting">review before applying</Text></Heading>
      <Text display="block" id="dreams-proposal-summary" style={{ whiteSpace: 'pre-wrap' }}>{p.summary}</Text>
      <Text type="code" display="block" id="dreams-proposal-meta">{p.meta}</Text>
      <Text type="supporting" display="block" id="dreams-proposal-note">{p.note}</Text>
      <VStack gap={4} as="ol" id="dreams-ops" aria-label="Proposed changes">
        {p.ops.map((op, i) => (
          <VStack gap={2} as="li" key={i} data-action={op.action}>
            <HStack gap={2} vAlign="center" wrap="wrap">
              <Badge variant={op.action === 'remove' ? 'warning' : 'success'} label={op.head[0]} />
              {op.head.slice(1, -1).map((t) => <Token key={t} size="sm" label={t} />)}
              <Text weight="semibold">{op.head.at(-1)}</Text>
            </HStack>
            <HStack gap={4} wrap="wrap"><NoteSide side={op.before} /><NoteSide side={op.after} /></HStack>
            <Text type="supporting" display="block">{op.why}</Text>
            {op.quotes.length ? <Quotes quotes={op.quotes} /> : <Text type="supporting">{op.noQuote}</Text>}
          </VStack>
        ))}
      </VStack>
      <HStack gap={2} hAlign="end">
        <Button id="dreams-reject" size="sm" label="Reject" aria-haspopup="dialog" isDisabled={p.rejectDisabled} onClick={store.reject} />
        <Button id="dreams-apply-proposal" size="sm" variant="primary" label="Apply proposal" aria-haspopup="dialog" isDisabled={p.applyDisabled} onClick={store.apply} />
      </HStack>
    </VStack>
  );
}

function Reflection({ r, store }) {
  return (
    <Section id="dreams-reflect" title="Model reflection" hint="optional, sends excerpts to a provider">
      <Text display="block" id="dreams-disclosure">{r.disclosure}</Text>
      <HStack gap={2} vAlign="center">
        <Badge id="dreams-reflect-state" variant={VARIANT[r.state.tone] ?? 'neutral'} label={r.state.text} />
        <Text type="supporting" id="dreams-reflect-when">{r.when}</Text>
      </HStack>
      {r.note && <Text display="block" id="dreams-reflect-note">{r.note}</Text>}
      {r.usage && <Text type="code" display="block" id="dreams-reflect-usage">{r.usage}</Text>}
      {r.error && <Text as="p" display="block" id="dreams-reflect-error" role="alert" style={ERROR}>{r.error}</Text>}
      <HStack gap={2} vAlign="center" wrap="wrap" role="group" aria-label="Model reflection actions">
        <Button id="dreams-propose" size="sm" label="Generate proposal..." aria-haspopup="dialog" aria-describedby="dreams-propose-hint"
          isDisabled={r.proposeDisabled} onClick={store.propose} />
        {r.cancel && <Button id="dreams-cancel" size="sm" label="Cancel generation" isDisabled={r.cancel.disabled} onClick={store.cancel} />}
        <StatusLine id="dreams-reflect-status" text={r.status.text} tone={r.status.tone} />
      </HStack>
      <Text type="supporting" display="block" id="dreams-propose-hint">{r.proposeHint}</Text>
      {r.proposal && <Proposal p={r.proposal} store={store} />}
      <Heading level={4}><span id="dreams-notes-title">Accepted notes</span> <Text type="supporting">typed, applied by you</Text></Heading>
      {r.notesEmpty && <Text type="supporting" display="block" id="dreams-notes-empty">{r.notesEmpty}</Text>}
      <VStack gap={3} as="ul" id="dreams-notes" aria-labelledby="dreams-notes-title">
        {r.notes.map((n, i) => (
          <VStack gap={1} as="li" key={i}>
            <HStack gap={2} vAlign="center">
              {n.head.length > 1 && <Token size="sm" label={n.head[0]} />}
              <Text weight="semibold">{n.head.at(-1)}</Text>
            </HStack>
            {n.text && <Text display="block" style={{ whiteSpace: 'pre-wrap' }}>{n.text}</Text>}
            {n.meta && <Text type="supporting" display="block">{n.meta}</Text>}
            {n.quotes.length > 0 && <Collapsible trigger={<Text type="supporting">Where it came from</Text>} defaultIsOpen={false}><Quotes quotes={n.quotes} /></Collapsible>}
            {n.sources.length > 0 && <Sources sources={n.sources} />}
          </VStack>
        ))}
      </VStack>
      <Text type="supporting" display="block">
        New Team and Pipeline runs get accepted notes in their starting context through a compact index, within the same size limit as project memory. Runs do not look notes up on demand.
      </Text>
      <Lines id="dreams-reflect-limits" label="Reflection limitations" items={r.limits} />
    </Section>
  );
}

function Settings({ s, store }) {
  const f = s.fields;
  const num = (id, name, label, hint, extra = {}) => (
    <TextInput id={id} label={label} description={hint} value={f[name]} onChange={(v) => store.setField(name, v)} inputMode="numeric" autoComplete="off"
      isDisabled={s.disabled} status={s.invalid === name ? { type: 'error' } : undefined} {...extra} />
  );
  return (
    <form id="dreams-settings" noValidate aria-labelledby="dreams-settings-title" onSubmit={(ev) => { ev.preventDefault(); store.saveSettings(); }}>
      <VStack gap={3}>
        <Heading level={3}><span id="dreams-settings-title">Settings</span></Heading>
        <CheckboxInput id="dreams-enabled" label="Sweep automatically" value={f.enabled} isDisabled={s.disabled} onChange={(v) => store.setField('enabled', v)}
          description="Only while no run of this project is going. Off keeps memory and history and stops automatic sweeps." />
        {num('dreams-interval', 'interval', 'Interval', s.intervalHint, { labelTooltip: 'minutes, 15-10080', 'aria-describedby': 'dreams-interval-hint' })}
        <span id="dreams-interval-hint" hidden>{s.intervalHint}</span>
        <CheckboxInput id="dreams-apply" label="Apply retry recommendations to new runs" value={f.applyPolicy} isDisabled={s.disabled} onChange={(v) => store.setField('applyPolicy', v)}
          description="Separate from automatic sweeps. Can only lower a configured retry limit; it never raises one, skips a check, changes a model or tool, or approves a gate. Takes effect when the next run starts." />
        {s.reflection && (
          <VStack gap={3} as="fieldset" id="dreams-reflect-settings" aria-label="Model reflection">
            <Text type="label">Model reflection</Text>
            <Selector id="dreams-model" label="Model" description="signed-in providers only" options={toSelector(s.modelOptions)} value={f.model || NONE}
              isDisabled={s.disabled} onChange={(v) => store.setField('model', fromSelector(v))} status={s.invalid === 'model' ? { type: 'error' } : undefined} />
            <Text type="supporting" display="block" id="dreams-model-hint">{s.modelHint}</Text>
            <CheckboxInput id="dreams-reflect-auto" label="Generate proposals automatically" value={f.reflectionEnabled} isDisabled={s.disabled}
              onChange={(v) => store.setField('reflectionEnabled', v)}
              description="Separate from Generate proposal. Only with automatic sweeps on, a model chosen, the project idle, new run excerpts and no proposal waiting. Every generation is a provider request that may be charged. A proposal is never applied automatically." />
            <HStack gap={2} wrap="wrap">
              {num('dreams-tokens', 'tokens', 'Output tokens', '256-4096')}
              {num('dreams-timeout', 'timeout', 'Time limit', 'seconds, 10-60')}
            </HStack>
          </VStack>
        )}
        {s.error && <Text as="p" display="block" id="dreams-settings-error" role="alert" style={ERROR}>{s.error}</Text>}
        <HStack gap={2} hAlign="end" vAlign="center" wrap="wrap">
          <StatusLine id="dreams-settings-status" text={s.status.text} tone={s.status.tone} />
          {s.reset && <Button id="dreams-settings-reset" size="sm" label="Undo changes" onClick={store.resetSettings} />}
          <Button id="dreams-settings-save" size="sm" type="submit" variant="primary" label="Save settings" isDisabled={s.saveDisabled} />
        </HStack>
      </VStack>
    </form>
  );
}

const EVAL_COLUMNS = [
  { key: 'engine', header: 'Engine' },
  { key: 'cohort', header: 'Cohort', renderCell: (v) => <Text type="code" title={v.cohortTitle}>{v.cohort}</Text> },
  {
    key: 'cap', header: 'Limit', renderCell: (v) => (
      <HStack gap={1} vAlign="center">
        <Text type="code">{v.cap}</Text>
        {v.incumbent && <Token size="sm" label="configured" />}
        {v.recommended && <Badge variant="warning" label="recommended" />}
      </HStack>
    ),
  },
  { key: 'score', header: 'Score' },
  { key: 'quality', header: 'Quality' },
  { key: 'attempts', header: 'Attempts' },
  { key: 'rounds', header: 'Rounds' },
  { key: 'result', header: 'Result' },
];

function Content({ c, store }) {
  const a = c.actions;
  return (
    <VStack gap={6} id="dreams-content">
      <VStack gap={1} as="section" aria-label="Status">
        <HStack gap={2} vAlign="center">
          <Badge id="dreams-state" data-tone={c.state.tone || undefined} variant={VARIANT[c.state.tone] ?? 'neutral'} label={c.state.text} />
          <Text type="supporting" id="dreams-last">{c.last}</Text>
        </HStack>
        {c.stateNote && <Text display="block" id="dreams-state-note">{c.stateNote}</Text>}
        <Text type="code" display="block" id="dreams-counts">{c.counts}</Text>
        <Text type="supporting" display="block" id="dreams-schedule">{c.schedule}</Text>
      </VStack>
      {c.preview && (
        <VStack gap={2} id="dreams-preview">
          <Text display="block"><Text weight="semibold">Preview, not saved.</Text> This is what a sweep would compute from the sources as they are now. Memory, recommendations and the diary below are read only until you run a sweep.</Text>
          <HStack><Button id="dreams-preview-exit" size="sm" label="Show saved" onClick={store.exitPreview} /></HStack>
        </VStack>
      )}
      <Section id="dreams-local" title="Local consolidation" hint="deterministic, no model calls">
        <HStack gap={2} vAlign="center" wrap="wrap" role="group" aria-labelledby="dreams-local-title">
          <Button id="dreams-run-preview" size="sm" label="Preview" aria-describedby="dreams-run-preview-hint" isDisabled={a.previewDisabled} onClick={store.runPreview} />
          <Button id="dreams-sweep" size="sm" variant="primary" label="Run sweep" isDisabled={a.sweepDisabled} onClick={store.sweep} />
          <Button id="dreams-rollback" size="sm" label="Roll back" aria-haspopup="dialog" title={a.rollbackTitle}
            isDisabled={a.rollbackDisabled} data-none={a.rollbackNone || undefined} onClick={store.rollback} />
          <StatusLine id="dreams-action-status" text={a.status.text} tone={a.status.tone} />
        </HStack>
        <Text type="supporting" display="block" id="dreams-run-preview-hint">Preview computes without saving. Run sweep saves and can be rolled back. Neither sends anything to a model.</Text>
      </Section>
      {c.reflection && <Reflection r={c.reflection} store={store} />}
      {c.settings && <Settings s={{ ...c.settings, modelHint: c.reflection?.modelHint ?? '' }} store={store} />}
      <Divider />
      <Section id="dreams-phases" title="Phases">
        <VStack gap={2} as="ol" id="dreams-phases" aria-label="Light, REM and Deep phases">
          {c.phases.map((p) => (
            <VStack gap={0.5} as="li" key={p.phase} data-phase={p.phase}>
              <HStack gap={2}><Text weight="semibold">{p.name}</Text><Text type="code">{p.count}</Text></HStack>
              <Text display="block">{p.status}</Text>
              <Text type="supporting" display="block">{p.note}</Text>
            </VStack>
          ))}
        </VStack>
      </Section>
      <Section id="dreams-memory" title="Project memory" hint="promoted, with sources">
        {c.memoryEmpty && <Text type="supporting" display="block" id="dreams-memory-empty">{c.memoryEmpty}</Text>}
        <VStack gap={3} as="ul" id="dreams-memory" aria-labelledby="dreams-memory-title">
          {c.memory.map((m, i) => (
            <VStack gap={1} as="li" key={i}>
              <HStack gap={2} vAlign="center" wrap="wrap"><Text display="block">{m.text}</Text><Token size="sm" label={m.score} /></HStack>
              <Text type="supporting" display="block">{m.meta}</Text>
              <Sources sources={m.sources} />
            </VStack>
          ))}
        </VStack>
      </Section>
      <Section id="dreams-candidates" title="Candidates" hint="score breakdown and gates">
        {c.candidatesEmpty && <Text type="supporting" display="block" id="dreams-candidates-empty">{c.candidatesEmpty}</Text>}
        <VStack gap={3} as="ul" id="dreams-candidates" aria-labelledby="dreams-candidates-title">
          {c.candidates.map((x, i) => (
            <VStack gap={1} as="li" key={i} data-eligible={String(x.eligible)}>
              <HStack gap={2} vAlign="center" wrap="wrap">
                <Text display="block">{x.text}</Text>
                <Badge variant={x.eligible ? 'success' : 'neutral'} label={x.gate} />
                <Token size="sm" label={x.score} />
              </HStack>
              <VStack gap={0.5} as="dl" aria-label="Score breakdown">
                {x.signals.map(([label, value]) => <HStack key={label} gap={2}><Text as="span" type="supporting">{label}</Text><Text type="code">{value}</Text></HStack>)}
              </VStack>
              {x.reasons.length > 0 && <Lines label="Why it is held back" items={x.reasons} />}
              <Collapsible trigger={<Text type="supporting">{x.sourcesLabel}</Text>} defaultIsOpen={false}><Sources sources={x.sources} /></Collapsible>
            </VStack>
          ))}
        </VStack>
      </Section>
      <Section id="dreams-replay" title="Retry replay">
        <Text type="supporting" display="block" id="dreams-replay-summary">{c.replay.summary}</Text>
        {c.replay.objective && <Text type="code" display="block" id="dreams-objective">{c.replay.objective}</Text>}
        {c.replay.evals.length > 0 && (
          <VStack id="dreams-evals-wrap" tabIndex={0} role="region" aria-label="Replay comparisons, scrolls sideways" style={{ overflowX: 'auto' }}>
            <Table data={c.replay.evals} columns={EVAL_COLUMNS} idKey={(v) => `${v.engine}-${v.cohortId}-${v.cap}`} density="compact" />
          </VStack>
        )}
        {(c.replay.recs.length > 0 || c.replay.noRecs) && (
          <VStack gap={1} as="ul" id="dreams-recs" aria-label="Recommendations">
            {c.replay.recs.map((r, i) => (
              <VStack gap={0.5} as="li" key={i} title={r.title || undefined}>
                <Text display="block">{r.text}</Text>
                {r.rationale && <Text type="supporting" display="block">{r.rationale}</Text>}
              </VStack>
            ))}
            {c.replay.noRecs && <Text as="li" type="supporting" display="block">{c.replay.noRecs}</Text>}
          </VStack>
        )}
        <Lines id="dreams-replay-limits" label="Replay coverage" items={c.replay.limits} />
      </Section>
      <Section id="dreams-diary" title="Diary" hint="a narrative log, never read as evidence">
        {c.diaryEmpty && <Text type="supporting" display="block" id="dreams-diary-empty">{c.diaryEmpty}</Text>}
        <VStack gap={1} as="ol" id="dreams-diary" aria-labelledby="dreams-diary-title">
          {c.diary.map((x, i) => (
            <HStack gap={2} as="li" key={i} wrap="wrap">
              <Text type="code">{x.at}</Text><Text>{x.text}</Text><Text type="supporting">{x.promoted}</Text>
            </HStack>
          ))}
        </VStack>
      </Section>
      <Section id="dreams-limits" title="Limitations">
        <Lines id="dreams-limits" label="Limitations" items={c.limits} />
      </Section>
    </VStack>
  );
}

export function DreamsDrawer({ store }) {
  const s = useStore(store);
  useEffect(() => {
    if (!s.open || !s.focus.to) return;
    requestAnimationFrame(() => (FOCUS[s.focus.to]?.() ?? control(s.focus.to))?.focus());
  }, [s.open, s.focus.seq]);
  const close = (open) => { if (!open) store.requestClose(); };
  return (
    <Drawer isOpen={s.open} onOpenChange={close} label={`Dreams ${s.project}`.trim()} width={720} id="dreams-dialog" purpose="form">
      <Layout
        header={<DrawerHeader title={<>Dreams <Text type="supporting" id="dreams-project">{s.project}</Text></>} onOpenChange={close} hasDivider />}
        content={(
          <LayoutContent padding={4}>
            <VStack gap={4} id="dreams-body" aria-busy={s.busy}>
              <Text type="supporting" display="block" id="dreams-intro">
                Local consolidation is a deterministic offline pass over this project's recorded, verified run outcomes, and a replay of retry limits on the attempts those runs already made. No agent, tool or model runs for it and it costs no tokens. Model reflection is separate and optional: it sends redacted excerpts to a provider you choose and only proposes notes for you to review. Memory and notes are advisory history for later runs, not instructions, and nothing here promises better results.
              </Text>
              {s.error && <Text as="p" display="block" id="dreams-error" role="alert" style={ERROR}>{s.error}</Text>}
              {s.retry && <HStack id="dreams-retry-row"><Button id="dreams-retry" size="sm" label="Try again" onClick={store.retry} /></HStack>}
              <Text as="p" display="block" id="dreams-status" role="status" aria-live="polite" tabIndex={-1}>{s.status}</Text>
              {s.empty && <Text type="supporting" display="block" id="dreams-empty">{s.empty}</Text>}
              {s.content && <Content c={s.content} store={store} />}
            </VStack>
          </LayoutContent>
        )}
        footer={(
          <LayoutFooter hasDivider padding={3}>
            <HStack gap={2} hAlign="between" vAlign="center">
              <Text type="supporting" id="dreams-foot">{s.foot}</Text>
              <Button label="Close" data-close onClick={() => store.requestClose()} />
            </HStack>
          </LayoutFooter>
        )}
      />
    </Drawer>
  );
}

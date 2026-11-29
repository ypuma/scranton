// The run control's panels in the main column: the human-answer panel, the exit output of a run process that died,
// recovery of a chat an earlier run still holds with the note a release leaves, and the empty state's words.
// Rendered from run-panels-store.js; control-panel.js decides what they say. Server text is only ever a text child.
import { useEffect, useRef } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Code } from '@astryxdesign/core/Code';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { VStack } from '@astryxdesign/core/VStack';
import { StatusLine } from '../status-line.jsx';
import { useStore } from '../use-store.js';

// the panels sit in the older page's column, spaced as its other panels are
const SLOT = { margin: 'var(--s3) var(--gutter) 0' };
const PRE = { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: 0 };
const WAITING = { borderColor: 'var(--color-border-warning)' };
const FAILED = { borderColor: 'var(--color-border-error)' };
const control = (id) => {
  const el = document.getElementById(id);
  return el?.matches('input, textarea, button, [tabindex]') ? el : el?.querySelector('input, textarea, button') ?? el;
};

// focus follows the store's requests; 'hitl-first' is the first decision button
function useFocus(s) {
  useEffect(() => {
    const to = s.focus.to;
    if (!to) return;
    requestAnimationFrame(() => {
      const el = to === 'hitl-first' ? document.querySelector('#hitl-actions button') : control(to);
      el?.focus();
    });
  }, [s.focus.seq]);
}

function Head({ id, title, meta }) {
  return (
    <HStack gap={3} vAlign="baseline">
      <Text type="supporting" aria-hidden="true" style={{ color: 'var(--color-text-warning)' }}>■</Text>
      <Heading level={2}><span id={id} tabIndex={-1}>{title}</span></Heading>
      {meta && <Text type="supporting" id={`${id.replace('-title', '')}-meta`} title={meta} style={{ marginLeft: 'auto', fontFamily: 'var(--font-family-code)' }}>{meta}</Text>}
    </HStack>
  );
}

function Hitl({ h, store }) {
  const submit = (ev) => {
    ev.preventDefault();
    store.act('sendFeedback');
  };
  const keys = (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      store.act('cancelFeedback');
    } else if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) submit(ev);
  };
  return (
    <Card role="region" id="hitl" aria-labelledby="hitl-title" padding={4} style={{ ...SLOT, ...WAITING }}>
      <VStack gap={3}>
        <Head id="hitl-title" title={h.title} meta={h.meta} />
        <Text as="p" display="block" id="hitl-reason" style={{ ...PRE, maxHeight: '4.8em', overflow: 'auto', fontFamily: 'var(--font-family-code)' }}>{h.reason}</Text>
        {h.actions && (
          <HStack gap={2} wrap="wrap" id="hitl-actions" role="group" aria-label="Your decision">
            {h.options.map((o) => (
              <Button key={o.decision} id={`hitl-decision-${o.decision}`} data-decision={o.decision} label={o.label} variant={o.primary ? 'primary' : undefined}
                isDisabled={h.disabled} aria-expanded={o.decision === 'feedback' ? h.feedback.open : undefined} onClick={() => store.act('decide', o.decision)} />
            ))}
          </HStack>
        )}
        {h.actions && h.feedback.open && (
          <form id="hitl-feedback" noValidate onSubmit={submit}>
            <VStack gap={2}>
              <TextArea id="hitl-text" label={<>{h.feedbackLabel} <Text type="supporting">sent to its inbox, then the milestone continues</Text></>}
                value={h.feedback.text} rows={4} htmlMaxLength={16000} onChange={(v) => store.act('setFeedback', v)} onKeyDown={keys}
                status={h.feedback.invalid ? { type: 'error' } : undefined} aria-describedby="hitl-count" />
              <HStack gap={2} hAlign="end" vAlign="center" wrap="wrap">
                <span className="dictate" data-dictate="hitl-text" hidden />
                <Text type="supporting" id="hitl-count">{h.feedback.count}</Text>
                <Button id="hitl-cancel" label="Cancel" onClick={() => store.act('cancelFeedback')} />
                <Button id="hitl-send" type="submit" variant="primary" label="Send feedback" isDisabled={h.disabled} />
              </HStack>
            </VStack>
          </form>
        )}
        <HStack gap={2} vAlign="center" wrap="wrap">
          <div id="hitl-status" tabIndex={-1}><StatusLine text={h.status.text} tone={h.status.tone} /></div>
          {h.status.again && <Button id="hitl-again" size="sm" label="Answer again" onClick={() => store.act('answerAgain')} />}
        </HStack>
      </VStack>
    </Card>
  );
}

function Exit({ x, store }) {
  const tail = useRef(null);
  // the end of the output is what explains the exit: it is in view first
  useEffect(() => {
    if (tail.current) tail.current.scrollTop = tail.current.scrollHeight;
  }, [x.key]);
  return (
    <Card role="region" id="exit-panel" aria-labelledby="exit-title" padding={0} style={{ ...SLOT, ...FAILED, overflow: 'hidden' }}>
      <HStack gap={3} vAlign="center" style={{ padding: 'var(--spacing-2) var(--spacing-2) var(--spacing-2) var(--spacing-4)' }}>
        <Heading level={2}><span id="exit-title">{x.title}</span></Heading>
        <Text type="supporting" id="exit-aside" title={x.asideTitle} style={{ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{x.aside}</Text>
        <Button id="exit-dismiss" size="sm" label="Dismiss" onClick={() => store.act('dismissExit')} />
      </HStack>
      {x.hint && <Text as="p" display="block" id="exit-hint" weight="semibold" style={{ margin: 0, padding: '0 var(--spacing-4) var(--spacing-2)' }}>{x.hint}</Text>}
      <Text as="div" display="block" id="exit-tail" ref={tail} tabIndex={0} aria-label="Last output of the run process"
        style={{ ...PRE, maxHeight: '16rem', overflow: 'auto', padding: 'var(--spacing-3) var(--spacing-4)', fontFamily: 'var(--font-family-code)', borderTop: '1px solid var(--color-border)' }}>
        {x.tail}
      </Text>
    </Card>
  );
}

function Recovery({ r, store }) {
  return (
    <Card role="region" id="recovery" aria-labelledby="recovery-title" padding={4} style={{ ...SLOT, ...WAITING }}>
      <VStack gap={3}>
        <Head id="recovery-title" title={r.title} meta={r.meta} />
        <Text as="p" display="block" type="supporting" id="recovery-detail" style={{ margin: 0, maxWidth: '72ch' }}>{r.detail}</Text>
        {r.error && (
          <Text as="p" display="block" id="recovery-error" style={{ ...PRE, paddingLeft: 'var(--spacing-3)', borderLeft: '2px solid var(--color-border-error)', fontFamily: 'var(--font-family-code)' }}>{r.error}</Text>
        )}
        {r.times && <Text as="p" display="block" type="supporting" id="recovery-times" style={{ margin: 0 }}>{r.times}</Text>}
        <HStack gap={2} wrap="wrap">
          {r.stop.shown && <Button id="recovery-stop" label={r.stop.label} isDisabled={r.stop.disabled} onClick={() => store.act('stopOrphan')} />}
          {r.release.shown && <Button id="recovery-release" label={r.release.label} aria-haspopup="dialog" isDisabled={r.release.disabled} onClick={() => store.act('release')} />}
          <Button id="recovery-check" size="sm" label="Check again" onClick={() => store.act('checkRecovery')} />
        </HStack>
        <StatusLine id="recovery-status" text={r.status} />
      </VStack>
    </Card>
  );
}

export function RunPanels({ store, part }) {
  const s = useStore(store);
  useFocus(s);
  if (part === 'hitl') return s.hitl ? <Hitl h={s.hitl} store={store} /> : null;
  if (part === 'exit') return s.exit ? <Exit x={s.exit} store={store} /> : null;
  if (part === 'recovery') {
    return (
      <>
        {s.recovery && <Recovery r={s.recovery} store={store} />}
        {/* what a release could not check (Docker unreachable); shown once, after the panel is gone */}
        {s.releaseNote && <Text as="p" display="block" type="supporting" id="release-note" style={{ ...SLOT, overflowWrap: 'anywhere' }}>{s.releaseNote}</Text>}
      </>
    );
  }
  // the empty state's words: the terminal commands without the control API, else what to do in this chat
  const e = s.empty;
  if (!e.enabled) {
    return <Text as="p" display="block" id="empty-cli"><Text weight="semibold">No run yet</Text> - start one with <Code>scranton run &quot;...&quot;</Code> or <Code>scranton demo</Code></Text>;
  }
  return (
    <Text as="p" display="block" id="empty-control" data-kind={e.kind || undefined}>
      <Text weight="semibold" id="empty-control-title">{e.title}</Text> - <span id="empty-control-detail">{e.detail ?? <>start one with New run, or <Code>scranton run &quot;...&quot;</Code> in a terminal</>}</span>
    </Text>
  );
}

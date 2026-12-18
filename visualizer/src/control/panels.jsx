// Each decision stays in the work column so it cannot be dismissed with a drawer.
import { Dictation } from '../shared/dictation.jsx';
import { submitKey, shortcutKey } from '../shared/focus.js';
import { useEffect, useRef } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Code } from '@astryxdesign/core/Code';
import { HStack } from '@astryxdesign/core/HStack';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { VStack } from '@astryxdesign/core/VStack';
import { shortcut } from '/js/platform.js';
import { StatusLine } from '../status-line.jsx';
import { useStore } from '../use-store.js';

function useFocus(store, part, { to, seq }) {
  useEffect(() => {
    if (!to?.startsWith(part + '-')) return;
    const frame = requestAnimationFrame(() => {
      const node = to === 'hitl-first' ? document.querySelector('#hitl-actions button') : document.getElementById(to);
      const target = node?.matches('textarea, button, [tabindex]') ? node : node?.querySelector('textarea, button');
      if (!target || !store.consumeFocus(seq)) return;
      if (to.endsWith('-title')) {
        target.focus({ preventScroll: true });
        target.closest('.run-panel')?.scrollIntoView?.({ block: 'nearest' });
      } else target.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [store, part, to, seq]);
}

function RunPanel({ id, label, title, meta, action, children }) {
  const name = id === 'exit' ? 'exit-panel' : id;
  return (
    <section className="run-slot" aria-label={label}>
      <article id={name} className="run-panel" aria-labelledby={id + '-title'}>
        <header className="run-heading">
          <VStack gap={1}>
            <HStack className="run-caption" vAlign="center" wrap="wrap" gap={2}>
              <strong>{label}</strong>
              {meta && <small id={id + '-meta'}>{meta}</small>}
            </HStack>
            <h2 id={id + '-title'} tabIndex={-1}>{title}</h2>
          </VStack>
          {action}
        </header>
        {children}
      </article>
    </section>
  );
}

function Feedback({ h, store }) {
  function submit(ev) {
    ev.preventDefault();
    if (!h.disabled) store.act('sendFeedback');
  }
  function keys(ev) {
    if (h.disabled || !shortcutKey(ev)) return;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      store.act('cancelFeedback');
    } else if (submitKey(ev)) submit(ev);
  }
  return (
    <form id="hitl-feedback" noValidate onSubmit={submit}>
      <VStack gap={3}>
        <TextArea id="hitl-text" label={<>{h.feedbackLabel} <Text type="supporting">The milestone continues after you send.</Text></>}
          value={h.feedback.text} rows={4} htmlMaxLength={16000} onChange={(v) => store.act('setFeedback', v)} onKeyDown={keys}
          isReadOnly={h.disabled} status={h.feedback.invalid ? { type: 'error' } : undefined}
          aria-describedby={h.feedback.invalid ? 'hitl-count hitl-status' : 'hitl-count'} />
        <HStack gap={2} vAlign="center" wrap="wrap" className="run-reply">
          <small id="hitl-count">{h.feedback.count}</small>
          <Dictation target="hitl-text" owner={h.key} />
          <small className="run-key">{shortcut('Enter')} to send</small>
          <Button id="hitl-cancel" label="Cancel" isDisabled={h.disabled} onClick={() => store.act('cancelFeedback')} />
          <Button id="hitl-send" type="submit" variant="primary" label="Send feedback" isDisabled={h.disabled} />
        </HStack>
      </VStack>
    </form>
  );
}

function Hitl({ h, store }) {
  const starts = [h.title + ': '];
  if (/[.!?:]$/.test(h.title)) starts.push(h.title + ' ');
  const prefix = starts.find(start => h.reason?.startsWith(start));
  const reason = prefix ? h.reason.slice(prefix.length) : h.reason;
  return (
    <RunPanel id="hitl" label={h.actions ? 'Decision needed' : 'Your answer'} title={h.title} meta={h.meta}>
      {reason && reason !== h.title && <p className="run-evidence" id="hitl-reason" tabIndex={0}>{reason}</p>}
      {h.actions && (
        <HStack gap={2} wrap="wrap" className="run-options" id="hitl-actions" role="group" aria-label="Your decision">
          {h.options.map(o => (
            <Button key={o.decision} id={`hitl-decision-${o.decision}`} data-decision={o.decision} label={o.label}
              variant={o.primary && !h.feedback.open ? 'primary' : undefined} isDisabled={h.disabled}
              aria-expanded={o.decision === 'feedback' ? h.feedback.open : undefined} onClick={() => store.act('decide', o.decision)} />
          ))}
        </HStack>
      )}
      {h.actions && h.feedback.open && <Feedback h={h} store={store} />}
      <footer className="run-result" id="hitl-status" tabIndex={-1}>
        <StatusLine text={h.status.text} tone={h.status.tone} />
        {h.status.again && <Button id="hitl-again" size="sm" label="Answer again" onClick={() => store.act('answerAgain')} />}
      </footer>
    </RunPanel>
  );
}

function Exit({ x, store }) {
  const tail = useRef(null);
  useEffect(() => {
    if (tail.current) tail.current.scrollTop = tail.current.scrollHeight;
  }, [x.key, x.tail]);
  return (
    <RunPanel id="exit" label={x.stopRequested ? 'Stop requested' : 'Run interrupted'} title={x.title}
      action={<Button id="exit-dismiss" size="sm" label="Dismiss" onClick={() => store.act('dismissExit')} />}>
      <small id="exit-aside" title={x.asideTitle}>{x.aside}</small>
      {x.hint && <p id="exit-hint">{x.hint}</p>}
      <pre className="run-evidence" id="exit-tail" ref={tail} role="region" aria-label="Last output of the run process" tabIndex={0}>
        {x.tail || 'No output captured'}
      </pre>
    </RunPanel>
  );
}

function Recovery({ r, store }) {
  const state = { alive: 'Process active', gone: 'Process ended', unknown: 'Process unverified' }[r.owner] ?? 'Recovery';
  return (
    <RunPanel id="recovery" label={state} title={r.title} meta={r.meta}>
      <p id="recovery-detail">{r.detail}</p>
      {(r.host || r.times) && (
        <HStack className="run-identity" gap={3} wrap="wrap">
          {r.host && <small>Host <bdi>{r.host}</bdi></small>}
          {r.times && <small id="recovery-times">{r.times}</small>}
        </HStack>
      )}
      {r.error && <pre className="run-evidence" role="region" aria-label="Recovery error" tabIndex={0} id="recovery-error">{r.error}</pre>}
      <HStack gap={2} wrap="wrap" className="run-options">
        {r.stop.shown && <Button id="recovery-stop" label={r.stop.label} aria-haspopup="dialog" isDisabled={r.stop.disabled} onClick={() => store.act('stopOrphan')} />}
        {r.release.shown && <Button id="recovery-release" label={r.release.label} aria-haspopup="dialog" isDisabled={r.release.disabled} onClick={() => store.act('release')} />}
        <Button id="recovery-check" label="Check again" onClick={() => store.act('checkRecovery')} />
      </HStack>
      <StatusLine id="recovery-status" text={r.status} />
    </RunPanel>
  );
}

function Empty({ e, store }) {
  if (e.kind === 'offline') return (
    <HStack className="run-offline" gap={3} vAlign="center" wrap="wrap">
      <VStack gap={1}>
        <strong role="status">{e.title}</strong>
        <Text type="supporting">{e.detail}</Text>
      </VStack>
      <Button id="control-retry" label="Retry" onClick={() => store.act('retryControl')} />
    </HStack>
  );
  if (e.kind === 'checking') return <Text type="supporting" role="status">{e.title}…</Text>;
  if (!e.enabled) return (
    <Text as="p" display="block" id="empty-cli"><Text weight="semibold">No run yet</Text> - start one with <Code>scranton run &quot;...&quot;</Code> or <Code>scranton demo</Code></Text>
  );
  return (
    <VStack id="empty-control" data-kind={e.kind || undefined} gap={1}>
      <Text weight="semibold" id="empty-control-title">{e.title}</Text>
      <Text type="supporting" id="empty-control-detail">{e.detail ?? <>Start with New run or use <Code>scranton run &quot;...&quot;</Code> in a terminal.</>}</Text>
    </VStack>
  );
}

export function RunPanels({ store, part }) {
  const s = useStore(store);
  useFocus(store, part, s.focus);
  if (part === 'hitl') return s.hitl ? <Hitl h={s.hitl} store={store} /> : null;
  if (part === 'exit') return s.exit ? <Exit x={s.exit} store={store} /> : null;
  if (part === 'recovery') return (
    <>
      {s.empty.kind === 'offline' && <section className="run-slot"><Empty e={s.empty} store={store} /></section>}
      {s.recovery && <Recovery r={s.recovery} store={store} />}
      {s.releaseNote && <p id="release-note" className="run-slot">{s.releaseNote}</p>}
    </>
  );
  return s.empty.kind === 'offline' ? null : <Empty e={s.empty} store={store} />;
}

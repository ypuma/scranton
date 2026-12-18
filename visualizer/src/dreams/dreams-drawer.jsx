import { useEffect, useRef } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { DrawerShell, SheetSection } from '../shared/drawer-shell.jsx';
import { dialogTrigger, focusField } from '../shared/focus.js';
import { StatusLine } from '../status-line.jsx';
import { useStore } from '../use-store.js';
import { Evidence, Lines } from './evidence.jsx';
import { Notes, Proposal } from './proposal-review.jsx';
import { Settings } from './settings.jsx';

function Overview({ c, store }) {
  return (
    <SheetSection id="dreams-overview" title="Project history">
      <HStack gap={2} vAlign="center" hAlign="between" wrap="wrap">
        <Text id="dreams-state" data-tone={c.state.tone} weight="semibold">{c.state.text}</Text>
        <Text type="supporting" id="dreams-last">{c.last}</Text>
      </HStack>
      {c.stateNote && <Text display="block" id="dreams-state-note">{c.stateNote}</Text>}
      <p className="sr-only" id="dreams-counts">{c.counts}</p>
      <ul className="dream-metrics" aria-hidden="true">
        {c.countsList.map(([label, count]) => <li key={label}><strong>{count}</strong><small>{label}</small></li>)}
      </ul>
      {c.preview && (
        <HStack gap={2} id="dreams-preview" className="learning-copy" wrap="wrap" hAlign="between" vAlign="center">
          <Text display="block">Preview only. Run a sweep to save these results.</Text>
          <Button id="dreams-preview-exit" size="sm" label="Show saved" onClick={store.exitPreview} />
        </HStack>
      )}
      <Text type="supporting" display="block" id="dreams-schedule">{c.schedule}</Text>
    </SheetSection>
  );
}

function Sweep({ a, store, primary }) {
  return (
    <SheetSection id="dreams-local" title="Local sweep" titleId="dreams-local-title">
      <Text display="block" id="dreams-intro">
        Find recurring outcomes in verified runs and compare retry limits on recorded attempts. Sweeps run locally without model calls or tools.
      </Text>
      <HStack gap={2} vAlign="center" wrap="wrap" role="group" aria-labelledby="dreams-local-title">
        <Button id="dreams-run-preview" size="sm" label="Preview" aria-describedby="dreams-run-preview-hint" isDisabled={a.previewDisabled} onClick={store.runPreview} />
        <Button id="dreams-sweep" size="sm" variant={primary ? 'primary' : undefined} label="Run sweep" isDisabled={a.sweepDisabled} onClick={store.sweep} />
        <Button id="dreams-rollback" size="sm" label="Roll back…" aria-haspopup="dialog" title={a.rollbackTitle}
          isDisabled={a.rollbackDisabled || a.rollbackNone} data-none={a.rollbackNone || undefined} onClick={dialogTrigger(store.rollback)} />
        <StatusLine id="dreams-action-status" text={a.status.text} tone={a.status.tone} />
      </HStack>
      <Text type="supporting" display="block" id="dreams-run-preview-hint">
        Preview leaves memory unchanged. Roll back restores the state before the last saved change.
      </Text>
    </SheetSection>
  );
}

function Reflection({ r, store }) {
  return (
    <SheetSection id="dreams-reflect" title="Model reflection" titleId="dreams-reflect-title">
      <HStack gap={2} vAlign="center" hAlign="between" wrap="wrap">
        <Text id="dreams-reflect-state" weight="semibold" data-tone={r.state.tone}>{r.state.text}</Text>
        <Text type="supporting" id="dreams-reflect-when">{r.when}</Text>
      </HStack>
      {r.note && <Text display="block" id="dreams-reflect-note">{r.note}</Text>}
      {r.usage && <Text type="code" display="block" id="dreams-reflect-usage">{r.usage}</Text>}
      <VStack gap={2} className="dream-provider">
        <HStack gap={2} wrap="wrap" hAlign="between">
          <Text type="code">{r.selected}</Text>
          <Text type="supporting" id="dreams-reflect-budget">{r.budget}</Text>
        </HStack>
        <Text display="block" id="dreams-disclosure">{r.disclosure}</Text>
        {r.draftLimits && <Text display="block" data-tone="warn" id="dreams-limit-note">{r.draftLimits}</Text>}
      </VStack>
      <HStack gap={2} vAlign="center" wrap="wrap" role="group" aria-label="Model reflection actions">
        <Button id="dreams-propose" size="sm" label="Generate proposal…" aria-haspopup="dialog" aria-describedby="dreams-propose-hint dreams-disclosure"
          isDisabled={r.proposeDisabled} onClick={dialogTrigger(store.propose)} />
        {r.cancel && <Button id="dreams-cancel" size="sm" label="Cancel generation" isDisabled={r.cancel.disabled} onClick={store.cancel} />}
        <StatusLine id="dreams-reflect-status" text={r.status.text} tone={r.status.tone} />
      </HStack>
      <Text type="supporting" display="block" id="dreams-propose-hint">{r.proposeHint}</Text>
      <Text type="supporting" display="block" id="dreams-automatic">{r.automatic}</Text>
      <Lines id="dreams-reflect-limits" label="Reflection limitations" items={r.limits} />
    </SheetSection>
  );
}

function Feedback({ s, store }) {
  const error = s.error || s.content?.reflection?.error;
  return (
    <HStack className="learning-footer" gap={2} vAlign="center" hAlign="end" wrap="wrap">
      <VStack id="dreams-feedback" gap={1} tabIndex={-1}>
        {error && <Text display="block" id={s.error ? 'dreams-error' : 'dreams-reflect-error'} role="alert">{s.stale && 'Out of date. '}{error}</Text>}
        <Text display="block" id="dreams-status" role="status" tabIndex={-1}>{s.status}</Text>
        {s.foot && (!s.status || s.content?.settings?.reset) && <Text type="supporting" id="dreams-foot">{s.foot}</Text>}
      </VStack>
      {s.retry ? <HStack id="dreams-retry-row"><Button id="dreams-retry" label="Try again" onClick={store.retry} /></HStack>
        : s.content && <Button id="dreams-refresh" label="Refresh" isDisabled={s.busy || s.refreshing} onClick={() => store.retry()} />}
      <Button label="Close" data-close onClick={store.requestClose} />
    </HStack>
  );
}

function useDrawerFocus(s) {
  const placed = useRef(false);
  useEffect(() => {
    if (!s.open) { placed.current = false; return; }
    const { to, initial } = s.focus;
    const frame = requestAnimationFrame(() => {
      const dialog = document.getElementById('dreams-dialog');
      if (!dialog?.open) return;
      const close = dialog.querySelector('[data-close]');
      if (initial && placed.current && document.activeElement !== close) return;
      const el = to === 'close' ? close : document.getElementById(to === 'status' ? 'dreams-status' : to);
      const target = el?.matches('input, button, [tabindex]') ? el : el?.querySelector('input, button') ?? el;
      focusField(target, document.getElementById('dreams-feedback'));
      placed.current = true;
    });
    return () => cancelAnimationFrame(frame);
  }, [s.open, s.focus.seq]);
}

export function DreamsDrawer({ store }) {
  const s = useStore(store), c = s.content, r = c?.reflection;
  const proposal = r?.proposal;
  useDrawerFocus(s);
  const sections = !c ? [] : [
    ['dreams-overview', 'Overview'], ...(proposal ? [['dreams-proposal', 'Review ' + proposal.ops.length]] : []),
    ['dreams-local', 'Sweep'], ...(r ? [['dreams-reflect', 'Reflection']] : []),
    ['dreams-settings-section', 'Settings'], ['dreams-memory-section', 'Memory'], ['dreams-replay', 'Replay'], ['dreams-diary-section', 'Diary'],
  ];
  return (
    <DrawerShell id="dreams-dialog" label={('Dreams ' + s.project).trim()} open={s.open} onClose={store.requestClose} purpose="form" width={680}
      title={<>Dreams <small className="learning-project" id="dreams-project">{s.project}</small></>}
      icon="M13.9 9.65A6.2 6.2 0 0 1 6.35 2.1a6.05 6.05 0 1 0 7.55 7.55ZM11.5 2v3m-1.5-1.5h3"
      sections={sections} footer={<Feedback s={s} store={store} />}>
      <VStack gap={3} id="dreams-body" aria-busy={s.busy}>
        {s.empty && <Text type="supporting" display="block" id="dreams-empty">{s.empty}</Text>}
        {c && (
          <VStack gap={3} id="dreams-content">
            <Overview c={c} store={store} />
            {proposal && <Proposal p={proposal} store={store} primary={!c.settings?.reset} />}
            <Sweep a={c.actions} store={store} primary={!c.settings?.reset && (!proposal || proposal.applyDisabled)} />
            {r && <Reflection r={r} store={store} />}
            {c.settings && <Settings s={c.settings} r={r} store={store} />}
            <Evidence c={c} notes={r && <Notes r={r} />} />
          </VStack>
        )}
      </VStack>
    </DrawerShell>
  );
}

// Skill instructions, journal fields and gap details may be model output.
// Keep them as plain text, including in history and confirmation prompts.
import { useEffect, useRef } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { Token } from '@astryxdesign/core/Token';
import { VStack } from '@astryxdesign/core/VStack';
import { Disclosure, DrawerShell, SheetSection } from '../shared/drawer-shell.jsx';
import { dialogTrigger, focusField } from '../shared/focus.js';
import { useStore } from '../use-store.js';

function SkillRows({ id, label, rows, choose }) {
  return (
    <VStack as="ul" gap={0} id={id} className="learning-rows" aria-labelledby={label}>
      {rows.map(k => (
        <VStack key={k.id} gap={2} as="li" data-skill={k.id} data-status={k.status} tabIndex={-1}>
          <HStack gap={2} vAlign="center" wrap="wrap">
            <Text weight="semibold">{k.title}</Text>
            <Token size="sm" label={k.status} />
            {k.locked && <Token size="sm" label="locked" />}
            <Text type="supporting">{k.id}</Text>
          </HStack>
          <Text display="block" data-part="body" className="learning-copy">{k.body}</Text>
          {k.reason && <Text type="supporting" display="block">{'Retired because ' + k.reason}</Text>}
          <Text type="supporting" display="block" data-part="where">{k.where}</Text>
          <Text type="code" display="block" data-part="evidence">{k.evidence}</Text>
          {k.actions.length > 0 && (
            <HStack gap={2} wrap="wrap" role="group" aria-label={'Actions for skill ' + k.id}>
              {k.actions.map(a => (
                <Button key={a.name} size="sm" label={a.label} data-act={a.name} isDisabled={a.disabled}
                  aria-label={a.label + ' ' + k.title} aria-haspopup={a.name === 'disable' ? 'dialog' : undefined}
                  onClick={e => choose(e.currentTarget, k.id, a.name)} />
              ))}
            </HStack>
          )}
        </VStack>
      ))}
    </VStack>
  );
}

function Overview({ state }) {
  return (
    <SheetSection id="skills-state" title="Pipeline skills" titleId="skills-state-title">
      <VStack gap={1}>
        <HStack wrap="wrap" vAlign="center" hAlign="between" gap={2}>
          <Text display="block" id="skills-state-line">{state.text}</Text>
          <Text type="supporting" display="block" id="skills-state-meta">{state.meta}</Text>
        </HStack>
        {state.counts && <Text type="supporting" display="block" id="skills-counts">{state.counts}</Text>}
        {state.last && <Text display="block" id="skills-last-learn" data-tone={state.lastFailed ? 'error' : undefined}>{state.last}</Text>}
      </VStack>
      <Text type="supporting" display="block" id="skills-intro">
        The Pipeline tests short instructions against recorded runs. Checks, reviews and approvals still apply.
      </Text>
    </SheetSection>
  );
}

function Learning({ sw, store }) {
  return (
    <SheetSection id="skills-switch" title="Learning" titleId="skills-switch-title">
      <HStack gap={2} vAlign="end" wrap="wrap" className="learning-controls">
        <Selector id="skills-mode" size="sm" label="Mode" value={sw.mode} options={sw.modes} isDisabled={sw.disabled} onChange={store.setMode} />
        <Button id="skills-on" size="sm" variant="primary" label={sw.onLabel} isDisabled={sw.onDisabled} onClick={store.turnOn} />
        {sw.offShown && <Button id="skills-off" size="sm" label={sw.offLabel} aria-haspopup="dialog" isDisabled={sw.disabled} onClick={dialogTrigger(store.turnOff)} />}
      </HStack>
      {sw.dirty && <Text display="block" id="skills-draft" role="status">{'Current ' + sw.current + ' · ' + sw.mode + ' selected, unapplied'}</Text>}
      <Text display="block" id="skills-mode-meaning">{sw.meaning}</Text>
      <Text type="supporting" display="block" id="skills-cost">{sw.cost}</Text>
    </SheetSection>
  );
}

function History({ h, store }) {
  return (
    <Disclosure id="skills-history" title={<Text id="skills-history-title">History</Text>} summary={h.available ? 'Latest 20 changes' : 'Unavailable'}
      open={h.open} onToggle={e => { if (e.currentTarget.open !== h.open) store.toggleHistory(e.currentTarget.open); }}>
      {!h.available ? <Text type="supporting" display="block" id="skills-history-note">{h.note}</Text> : (
        <VStack gap={3} id="skills-history-body" aria-busy={h.loading}>
          {h.loading && <Text type="supporting" display="block">Loading history…</Text>}
          {h.error && (
            <HStack gap={2} wrap="wrap" vAlign="center">
              <Text display="block" role="alert" id="skills-history-error">{h.error}</Text>
              <Button id="skills-history-retry" size="sm" label="Retry history" onClick={store.retryHistory} />
            </HStack>
          )}
          {h.empty && <Text type="supporting" display="block">{h.empty}</Text>}
          <HStack gap={2} vAlign="end" wrap="wrap" className="learning-controls">
            {h.choices.length > 0 && <Selector id="skills-rollback-to" label="Earlier revision" size="sm" options={h.choices}
              value={h.to} isDisabled={h.rollbackDisabled} onChange={store.setRollbackTo} />}
            <Button id="skills-rollback" size="sm" label="Roll back…" aria-haspopup="dialog" isDisabled={h.rollbackDisabled} onClick={dialogTrigger(store.rollback)} />
          </HStack>
          <Text type="supporting" display="block">Rolling back creates a new revision. You can undo it here.</Text>
          <VStack gap={0} as="ol" id="skills-journal" className="learning-rows" aria-label="Journal, newest first">
            {h.rows.map((r, i) => <Text key={i} as="li" type="code" display="block">{r.text}</Text>)}
          </VStack>
        </VStack>
      )}
    </Disclosure>
  );
}

// Keep focus near the decision that just completed. Never focus a second
// Approve or Reject automatically, or move someone who tabbed away.
function useDecisionFocus(s, store) {
  const goal = useRef(null);
  useEffect(() => {
    if (!s.open) { goal.current = null; return; }
    if (!goal.current) return;
    if (s.busy) {
      if (s.activeAction !== goal.current.action) goal.current = null;
      return;
    }
    const { row, next, dialog } = goal.current;
    goal.current = null;
    let frame;
    function restore() {
      frame = requestAnimationFrame(() => {
        if (!dialog?.open || ![dialog, document.body].includes(document.activeElement)) return;
        focusField(row.isConnected ? row : next, document.getElementById('skills-feedback'));
      });
    }
    const prompt = document.getElementById('confirm-dialog');
    if (prompt?.open) prompt.addEventListener('close', restore, { once: true });
    else restore();
    return () => { cancelAnimationFrame(frame); prompt?.removeEventListener('close', restore); };
  }, [s.open, s.busy, s.activeAction]);
  return (button, id, action) => {
    button.focus({ preventScroll: true });
    const row = button.closest('[data-skill]');
    goal.current = { action, row, next: row.nextElementSibling, dialog: button.closest('dialog') };
    store[action](id);
  };
}

function Feedback({ s, store }) {
  return (
    <HStack className="learning-footer" gap={2} vAlign="center" hAlign="end" wrap="wrap">
      <VStack id="skills-feedback" gap={1} tabIndex={-1}>
        {s.error && <Text display="block" id="skills-error" role="alert">{s.stale && 'Out of date. '}{s.error}</Text>}
        <Text display="block" id="skills-status" role="status">{s.status}</Text>
      </VStack>
      {s.retry ? <Button id="skills-retry" label="Try again" onClick={store.retry} />
        : s.content && <Button id="skills-refresh" label="Refresh" isDisabled={s.busy || s.loading} onClick={() => store.load()} />}
      <Button label="Close" data-close onClick={store.close} />
    </HStack>
  );
}

export function SkillsDrawer({ store }) {
  const s = useStore(store), c = s.content;
  const choose = useDecisionFocus(s, store);
  useEffect(() => {
    if (!s.open) return;
    const refresh = () => { if (!store.snapshot().loading) store.load(); };
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [store, s.open]);
  const pending = c?.skills.filter(k => k.status === 'proposed') ?? [];
  const live = c?.skills.filter(k => k.status !== 'proposed') ?? [];
  const sections = !c ? [] : [
    ['skills-state', 'Overview'], ...(pending.length ? [['skills-review', 'Review ' + pending.length]] : []),
    ['skills-switch', 'Learning'], ['skills-list', 'In use'], ['skills-gaps', 'Gaps'],
    ['skills-history', 'History', () => { if (!c.history.open) store.toggleHistory(true); }],
  ];
  return (
    <DrawerShell id="skills-dialog" label={('Skills ' + s.project).trim()} open={s.open} onClose={store.close} purpose="form" width={680}
      title={<>Skills <small className="learning-project" id="skills-project">{s.project}</small></>}
      icon="M8 3.5C6 2 3.5 2 1.5 2.5v10C4 12 6 12 8 13.5c2-1.5 4-1.5 6.5-1v-10C12.5 2 10 2 8 3.5Zm0 0v10"
      sections={sections} footer={<Feedback s={s} store={store} />}>
      <VStack id="skills-body" gap={0} aria-busy={s.busy || s.loading}>
        {c && (
          <VStack gap={3} id="skills-content">
            <Overview state={c.state} />
            {pending.length > 0 && (
              <SheetSection id="skills-review" title="Needs approval" titleId="skills-review-title">
                <Text type="supporting">Approve to start a trial. Reject to retire the suggestion.</Text>
                <SkillRows id="skills-proposals" label="skills-review-title" rows={pending} choose={choose} />
              </SheetSection>
            )}
            <Learning sw={c.switch} store={store} />
            <SheetSection id="skills-list" title="Trials and active skills" titleId="skills-list-title">
              {live.length ? (
                <Text type="supporting">Clean runs compare results with the skill and without it. P estimates the chance it helps.</Text>
              ) : <Text type="supporting" display="block" id="skills-empty">{c.skillsEmpty || 'No skill in use.'}</Text>}
              <SkillRows id="skills-items" label="skills-list-title" rows={live} choose={choose} />
            </SheetSection>
            <Disclosure id="skills-gaps" title={<Text id="skills-gaps-title">Open gaps</Text>} summary={String(c.gaps.length)}>
              {c.gaps.length ? (
                <VStack gap={0} as="ul" id="skills-gap-list" className="learning-rows" aria-labelledby="skills-gaps-title">
                  {c.gaps.map((g, i) => <Text key={i} as="li" type="code" display="block">{g}</Text>)}
                </VStack>
              ) : <Text type="supporting" display="block" id="skills-gap-list">none</Text>}
            </Disclosure>
            {!!c.retired.length && (
              <Disclosure id="skills-archive" title={<Text id="skills-retired-label">{c.retiredLabel}</Text>}>
                <SkillRows id="skills-retired" label="skills-retired-label" rows={c.retired} />
              </Disclosure>
            )}
            <History h={c.history} store={store} />
          </VStack>
        )}
      </VStack>
    </DrawerShell>
  );
}

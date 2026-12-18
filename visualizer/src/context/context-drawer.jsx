// The Context drawer of a chat (.enma/context-contract.md section 10, .enma/context-budget-contract.md section 11):
// what the next turn receives, its budget, the developer brief, Start fresh / Restore earlier turns, and the
// project's sharing switch and notes. Rendered from context-store.js; server text is only ever a text child.
import { Dictation } from '../shared/dictation.jsx';
import { Fragment, useEffect } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { DrawerShell, SheetSection, focusField } from '../shared/drawer-shell.jsx';
import { HStack } from '@astryxdesign/core/HStack';
import { ProgressBar } from '@astryxdesign/core/ProgressBar';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VStack } from '@astryxdesign/core/VStack';
import { StatusLine } from '../status-line.jsx';
import { useStore } from '../use-store.js';

const layers = 'M1.5 5 8 1.5 14.5 5 8 8.5 1.5 5ZM1.5 8l6.5 3.5L14.5 8M1.5 11 8 14.5l6.5-3.5';
const MODES = [{ value: 'percent', label: 'Window share (%)' }, { value: 'tokens', label: 'Fixed token count' }];
const control = (id) => {
  const el = document.getElementById(id);
  return el?.matches('input, textarea, button') ? el : el?.querySelector('input, textarea, button') ?? el;
};

// Reviewing the saved text never applies it or submits the surrounding form.
function Conflict({ id, conflict, busy, onUndo, onKeep }) {
  if (!conflict) return null;
  return (
    <VStack as="aside" id={id} gap={2} className="context-conflict" tabIndex={-1} aria-label="Resolve changes">
      <Text display="block" role="status" weight="semibold">{conflict.message}</Text>
      <details>
        <summary>View saved version</summary>
        <pre className="context-copy" tabIndex={0}>{conflict.saved}</pre>
      </details>
      <HStack gap={2} wrap="wrap">
        <Button size="sm" label="Use saved" isDisabled={busy} onClick={onUndo} />
        <Button size="sm" label={conflict.action || 'Keep my draft'} isDisabled={busy} onClick={onKeep} />
      </HStack>
    </VStack>
  );
}

// one collapsible block per section; React keeps the ones the human opened open across a reread (keyed by id)
function Blocks({ id, blocks }) {
  return (
    <VStack gap={2} id={id}>
      {blocks.map((b) => (
        <Collapsible key={b.id} defaultIsOpen={false} data-section={b.id} trigger={(
          <HStack gap={2} vAlign="center" wrap="wrap">
            <Text weight="semibold">{b.title}</Text>
            <Badge variant="neutral" label={b.kind} />
            <Text type="supporting">{b.size}</Text>
          </HStack>
        )}>
          <VStack gap={1}>
            <Text type="supporting" display="block">{b.note}</Text>
            {/* a scroller has to be reachable from the keyboard */}
            <pre className="context-copy" tabIndex={0} aria-label={b.title}>{b.text}</pre>
          </VStack>
        </Collapsible>
      ))}
    </VStack>
  );
}

function Budget({ b, store, busy }) {
  return (
    <form id="context-budget" noValidate aria-labelledby="context-budget-title" onSubmit={(ev) => { ev.preventDefault(); store.saveBudget(); }}>
      <SheetSection id="context-budget-section" title="Context budget" titleId="context-budget-title">
        <Conflict id="context-budget-conflict" conflict={b.conflict} busy={busy} onUndo={store.undoBudget} onKeep={store.keepBudget} />
        <HStack className="context-measure" gap={3} wrap="wrap">
          <VStack>
            <Selector id="context-budget-mode" label="Measured as" options={MODES} value={b.mode} isDisabled={b.disabled} onChange={(v) => v && store.setBudget('mode', v)} />
          </VStack>
          {/* the range goes under the input: as the field's description it sits above it and pushes it below the selector */}
          <VStack gap={1}>
            <TextInput id="context-budget-value" label="Value" value={String(b.value ?? '')} onChange={(v) => store.setBudget('value', v)}
              inputMode="numeric" autoComplete="off" isDisabled={b.disabled} status={b.invalid ? { type: 'error' } : undefined}
              aria-describedby="context-budget-range context-budget-preview" />
            <Text type="supporting" display="block" id="context-budget-range">{b.range}</Text>
          </VStack>
        </HStack>
        <Text type="supporting" display="block">{b.scopeHint}</Text>
        {b.onlyLabel && !b.conflict?.moved && (
          <CheckboxInput id="context-budget-only" label={b.onlyLabel} description="Other models keep the project rule." value={b.only} isDisabled={b.disabled}
            onChange={(v) => store.setBudget('only', v)} />
        )}
        <Text type="supporting" display="block" id="context-budget-preview">{b.preview}</Text>
        {b.error && <Text as="p" display="block" id="context-budget-error" role="alert">{b.error}</Text>}
        <HStack gap={2} hAlign="end" vAlign="center" wrap="wrap">
          <StatusLine id="context-budget-status" text={b.status.text} tone={b.status.tone} />
          {b.dirty && !b.conflict && <Button id="context-budget-undo" label="Undo changes" size="sm" isDisabled={busy} onClick={store.undoBudget} />}
          <Button id="context-budget-reset" size="sm" label="Reset to default" title={b.resetTitle} isDisabled={b.resetDisabled} onClick={store.resetBudget} />
          <Button id="context-budget-save" size="sm" type="submit" variant="primary" label="Save budget" isDisabled={b.saveDisabled} />
        </HStack>
      </SheetSection>
    </form>
  );
}

function Summary({ c }) {
  return (
    <SheetSection id="context-summary" title="Next turn">
      <HStack gap={2} vAlign="center" wrap="wrap">
        <Badge id="context-engine" variant="neutral" label={c.engine} />
        {c.truncated && <Badge id="context-truncated" variant="neutral" label="Shortened" />}
        {c.degraded && <Badge id="context-degraded" variant="warning" label="Degraded" />}
        <Text type="supporting" id="context-reset-at">{c.resetAt}</Text>
      </HStack>
      <Text display="block" id="context-usage">{c.usage}</Text>
      {c.meter && (
        <ProgressBar id="context-meter" label={c.meter.text} isLabelHidden value={c.meter.now} max={c.meter.max} variant="neutral" />
      )}
      {c.windowNote && <Text type="supporting" display="block" id="context-window-note">{c.windowNote}</Text>}
      {c.capped && <Text type="supporting" display="block" id="context-capped">{c.capped}</Text>}
      <dl id="context-figures">
        {c.figures.map(([k, v]) => <Fragment key={k}><dt>{k}</dt><dd>{v}</dd></Fragment>)}
      </dl>
      {c.flags && <Text display="block" id="context-flags" data-tone={c.flags.tone || undefined}>{c.flags.text}</Text>}
    </SheetSection>
  );
}

function NextTurn({ c }) {
  return (
    <>
      <SheetSection id="context-next" title="Included in order">
        {c.sectionsEmpty && <Text type="supporting" display="block" id="context-sections-empty">{c.sectionsEmpty}</Text>}
        <Blocks id="context-sections" blocks={c.sections} />
      </SheetSection>
      {c.developer && (
        <SheetSection id="context-developer-section" title="Developer brief" data-part="developer">
          <Text type="supporting" display="block" id="context-developer-usage">{c.developer.usage}</Text>
          {c.developer.empty && <Text type="supporting" display="block" id="context-developer-empty">Empty: the developer gets no conversation context with its next task.</Text>}
          <Blocks id="context-developer" blocks={c.developer.blocks} />
        </SheetSection>
      )}
    </>
  );
}

function History({ c, store }) {
  return (
    <SheetSection id="context-history" title="Chat history" titleId="context-history-title">
      <Text type="supporting" display="block" id="context-history-note">{c.history}</Text>
      <HStack gap={2} vAlign="center" wrap="wrap" role="group" aria-labelledby="context-history-title">
        <Button id="context-reset" size="sm" label="Start fresh from here" aria-expanded={c.reset.expanded} aria-controls={c.confirm ? 'context-reset-confirm' : undefined}
          isDisabled={c.reset.disabled} onClick={store.toggleReset} />
        {c.restore && <Button id="context-restore" size="sm" label="Restore earlier turns" isDisabled={c.restore.disabled} onClick={store.restore} />}
        <StatusLine id="context-action-status" text={c.action.text} tone={c.action.tone} />
      </HStack>
      {c.confirm && (
        <VStack gap={2} id="context-reset-confirm" role="group" aria-labelledby="context-reset-question">
          <Text as="p" display="block" id="context-reset-question">{c.confirm.question}</Text>
          <HStack gap={2} hAlign="end">
            <Button id="context-reset-cancel" size="sm" label="Cancel" isDisabled={c.confirm.disabled} onClick={store.cancelReset} />
            <Button id="context-reset-ok" size="sm" variant="primary" label="Start fresh" isDisabled={c.confirm.disabled} onClick={store.confirmReset} />
          </HStack>
        </VStack>
      )}
    </SheetSection>
  );
}

function Project({ c, store, busy }) {
  function shortcut(ev) {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === 's') {
      ev.preventDefault();
      if (!c.notes.saveDisabled) store.saveNotes();
    }
  }
  return (
    <form id="context-project" onKeyDown={shortcut} noValidate aria-labelledby="context-project-title" onSubmit={(ev) => { ev.preventDefault(); store.saveNotes(); }}>
      <SheetSection id="context-project-section" title="Project context" titleId="context-project-title">
        <Text type="supporting" id="context-project-name">{c.projectName}</Text>
        {c.projectError && <Text as="p" display="block" id="context-project-error" role="alert">{c.projectError}</Text>}
        {c.instructions && <Text type="supporting" display="block" id="context-instructions">{c.instructions}</Text>}
        {c.instructionsPaths && (
          <Collapsible id="context-instructions-nested" defaultIsOpen={false} trigger={<Text weight="semibold">AGENTS.md files in subfolders</Text>}>
            <VStack gap={1}>
              <Text type="supporting" display="block">Agents read the nearest one before they change files below it.</Text>
              <pre className="context-copy" id="context-instructions-paths" tabIndex={0} aria-label="AGENTS.md files in subfolders">{c.instructionsPaths}</pre>
            </VStack>
          </Collapsible>
        )}
        <CheckboxInput id="context-cross" label="Share context between the chats of this project" description={c.cross.hint} value={c.cross.checked}
          isDisabled={c.cross.disabled} onChange={(on) => store.setCross(on)} />
        <StatusLine id="context-cross-status" text={c.cross.status.text} tone={c.cross.status.tone} />
        <Conflict id="context-notes-conflict" conflict={c.notes.conflict} busy={busy} onUndo={store.undoNotes} onKeep={store.keepNotes} />
        <VStack gap={1}>
          <TextArea id="context-notes" label="Project notes" description="standing preferences for every chat of this project" value={c.notes.value} rows={6}
            htmlMaxLength={16000} onChange={store.setNotes} isDisabled={c.notes.disabled} status={c.notes.invalid ? { type: 'error' } : undefined}
            aria-describedby="context-notes-hint context-notes-count" />
          <HStack gap={2} hAlign="end" vAlign="center">
            <Dictation target="context-notes" owner={c.notes.project} />
            <Text type="supporting" id="context-notes-count">{c.notes.count}</Text>
          </HStack>
          <Text type="supporting" display="block" id="context-notes-hint">
            The Team planner receives the full notes when they fit in half its budget. Other roles and Pipeline chats get a shorter copy. Save empty notes to clear them.
          </Text>
        </VStack>
        {c.notes.error && <Text as="p" display="block" id="context-notes-error" role="alert">{c.notes.error}</Text>}
        <HStack gap={2} hAlign="end" vAlign="center" wrap="wrap">
          <StatusLine id="context-notes-status" text={c.notes.status.text} tone={c.notes.status.tone} />
          {c.notes.undo && !c.notes.conflict && <Button id="context-notes-undo" size="sm" label="Undo changes" onClick={store.undoNotes} />}
          <Button id="context-notes-save" size="sm" type="submit" variant="primary" label="Save notes" isDisabled={c.notes.saveDisabled} />
        </HStack>
      </SheetSection>
    </form>
  );
}

const sections = (c) => c ? [
  ['context-summary', 'Summary'], ['context-budget-section', 'Budget'], ['context-next', 'Content'],
  ...(c.developer ? [['context-developer-section', 'Developer']] : []),
  ['context-history', 'History'], ['context-project-section', 'Project'],
] : [];

export function ContextDrawer({ store }) {
  const s = useStore(store), c = s.content;
  useEffect(() => {
    if (!s.open) return;
    const refresh = () => store.foreground();
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [store, s.open]);
  useEffect(() => {
    if (!s.open || !s.focus.to) return;
    const frame = requestAnimationFrame(() => {
      if (s.focus.to === 'close') document.querySelector('#context-dialog [data-close]')?.focus({ preventScroll: true });
      else focusField(control(s.focus.to));
    });
    return () => cancelAnimationFrame(frame);
  }, [s.open, s.focus.seq]);
  const conflict = c?.notes.conflict ? 'context-notes-conflict' : c?.budget.conflict ? 'context-budget-conflict' : null;
  const footer = (
    <HStack gap={2} hAlign="between" vAlign="center" wrap="wrap">
      <Text type="supporting" id="context-foot" role="status">{s.foot || 'Applies to the next turn'}</Text>
      <HStack gap={2} wrap="wrap">
        {conflict && <Button size="sm" label="Review" onClick={() => focusField(document.getElementById(conflict))} />}
        <Button label="Close" data-close onClick={store.requestClose} />
      </HStack>
    </HStack>
  );
  return (
    <DrawerShell id="context-dialog" label="Context" title={<>Context <small id="context-chat">{s.chat}</small></>}
      icon={layers} width={720} open={s.open} onClose={store.requestClose} onEscape={store.escape} purpose="form"
      sections={sections(c)} footer={footer}>
      <VStack gap={3} id="context-body" aria-busy={s.busy}>
        {s.error && <Text as="p" display="block" id="context-error" role="alert">{s.error}</Text>}
        {s.retry && <HStack id="context-retry-row"><Button id="context-retry" size="sm" label="Try again" onClick={store.retry} /></HStack>}
        {s.empty && <Text type="supporting" display="block" id="context-empty">{s.empty}</Text>}
        {c && (
          <VStack gap={3} id="context-content">
            <Summary c={c} />
            <Budget b={c.budget} store={store} busy={s.busy} />
            <NextTurn c={c} />
            <History c={c} store={store} />
            <Project c={c} store={store} busy={s.busy} />
          </VStack>
        )}
      </VStack>
    </DrawerShell>
  );
}

// The Context drawer of a chat (.enma/context-contract.md section 10, .enma/context-budget-contract.md section 11):
// what the next turn receives, its budget, the developer brief, Start fresh / Restore earlier turns, and the
// project's sharing switch and notes. Rendered from context-store.js; server text is only ever a text child.
import { useEffect } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { Drawer, DrawerHeader } from '@astryxdesign/core/Drawer';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { Layout, LayoutContent, LayoutFooter } from '@astryxdesign/core/Layout';
import { ProgressBar } from '@astryxdesign/core/ProgressBar';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Token } from '@astryxdesign/core/Token';
import { VStack } from '@astryxdesign/core/VStack';
import { StatusLine } from '../status-line.jsx';
import { useStore } from '../use-store.js';

const ERROR = { color: 'var(--color-text-error)' };
const PRE = { whiteSpace: 'pre-wrap', fontFamily: 'var(--font-family-code)', maxHeight: '20rem', overflow: 'auto', margin: 0 };
const MODES = [{ value: 'percent', label: 'Share of the context window (%)' }, { value: 'tokens', label: 'Fixed number of tokens' }];
const control = (id) => {
  const el = document.getElementById(id);
  return el?.matches('input, textarea, button') ? el : el?.querySelector('input, textarea, button') ?? el;
};

function Section({ id, title, hint, children, ...rest }) {
  return (
    <VStack gap={2} as="section" aria-labelledby={`${id}-title`} {...rest}>
      <Heading level={3}><span id={`${id}-title`}>{title}</span>{hint && <Text type="supporting"> {hint}</Text>}</Heading>
      {children}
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
            <Badge variant={b.exact ? 'success' : 'neutral'} label={b.kind} />
            <Text type="supporting">{b.size}</Text>
          </HStack>
        )}>
          <VStack gap={1}>
            <Text type="supporting" display="block">{b.note}</Text>
            {/* a scroller has to be reachable from the keyboard */}
            <Text as="div" display="block" tabIndex={0} aria-label={b.title} style={PRE}>{b.text}</Text>
          </VStack>
        </Collapsible>
      ))}
    </VStack>
  );
}

function Budget({ b, store }) {
  return (
    <form id="context-budget" noValidate aria-labelledby="context-budget-title" onSubmit={(ev) => { ev.preventDefault(); store.saveBudget(); }}>
      <VStack gap={3}>
        <Heading level={3}><span id="context-budget-title">Budget</span> <Text type="supporting">for every chat of this project, in estimated tokens</Text></Heading>
        <HStack gap={2} wrap="wrap">
          <VStack style={{ flex: '1 1 14rem' }}>
            <Selector id="context-budget-mode" label="Measured as" options={MODES} value={b.mode} isDisabled={b.disabled} onChange={(v) => v && store.setBudget('mode', v)} />
          </VStack>
          {/* the range goes under the input: as the field's description it sits above it and pushes it below the selector */}
          <VStack gap={1} style={{ flex: '1 1 10rem' }}>
            <TextInput id="context-budget-value" label="Value" value={String(b.value ?? '')} onChange={(v) => store.setBudget('value', v)}
              inputMode="numeric" autoComplete="off" isDisabled={b.disabled} status={b.invalid ? { type: 'error' } : undefined}
              aria-describedby="context-budget-range context-budget-preview" />
            <Text type="supporting" display="block" id="context-budget-range">{b.range}</Text>
          </VStack>
        </HStack>
        {b.onlyLabel && (
          <CheckboxInput id="context-budget-only" label={b.onlyLabel} description="Other models keep the project rule." value={b.only} isDisabled={b.disabled}
            onChange={(v) => store.setBudget('only', v)} />
        )}
        <Text type="supporting" display="block" id="context-budget-preview">{b.preview}</Text>
        {b.error && <Text as="p" display="block" id="context-budget-error" role="alert" style={ERROR}>{b.error}</Text>}
        <HStack gap={2} hAlign="end" vAlign="center" wrap="wrap">
          <StatusLine id="context-budget-status" text={b.status.text} tone={b.status.tone} />
          <Button id="context-budget-reset" size="sm" label="Reset to default" title={b.resetTitle} isDisabled={b.resetDisabled} onClick={store.resetBudget} />
          <Button id="context-budget-save" size="sm" type="submit" variant="primary" label="Save budget" isDisabled={b.saveDisabled} />
        </HStack>
      </VStack>
    </form>
  );
}

function Content({ c, store }) {
  return (
    <VStack gap={6} id="context-content">
      <VStack gap={2} as="section" aria-label="Summary">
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
        <VStack gap={0.5} as="dl" id="context-figures">
          {c.figures.map(([k, v]) => <HStack key={k} gap={2}><Text as="span" type="supporting">{k}</Text><Text>{v}</Text></HStack>)}
        </VStack>
        {c.flags && <Text display="block" id="context-flags" data-tone={c.flags.tone || undefined}>{c.flags.text}</Text>}
      </VStack>
      <Budget b={c.budget} store={store} />
      <Section id="context-sections" title="Next turn receives" hint="in this order">
        {c.sectionsEmpty && <Text type="supporting" display="block" id="context-sections-empty">{c.sectionsEmpty}</Text>}
        <Blocks id="context-sections" blocks={c.sections} />
      </Section>
      {c.developer && (
        <Section id="context-developer" title="Developer brief" hint="sent to the Developer with each task" data-part="developer">
          <Text type="supporting" display="block" id="context-developer-usage">{c.developer.usage}</Text>
          {c.developer.empty && <Text type="supporting" display="block" id="context-developer-empty">Empty: the developer gets no conversation context with its next task.</Text>}
          <Blocks id="context-developer" blocks={c.developer.blocks} />
        </Section>
      )}
      <Section id="context-history" title="This chat's turns">
        <Text type="supporting" display="block" id="context-history-note">{c.history}</Text>
        <HStack gap={2} vAlign="center" wrap="wrap" role="group" aria-labelledby="context-history-title">
          <Button id="context-reset" size="sm" label="Start fresh from here" aria-expanded={c.reset.expanded} aria-controls="context-reset-confirm"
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
      </Section>
      <form id="context-project" noValidate aria-labelledby="context-project-title" onSubmit={(ev) => { ev.preventDefault(); store.saveNotes(); }}>
        <VStack gap={3}>
          <Heading level={3}><span id="context-project-title">Project</span> <Text type="supporting" id="context-project-name">{c.projectName}</Text></Heading>
          {c.projectError && <Text as="p" display="block" id="context-project-error" role="alert" style={ERROR}>{c.projectError}</Text>}
          {c.instructions && <Text type="supporting" display="block" id="context-instructions">{c.instructions}</Text>}
          {c.instructionsPaths && (
            <Collapsible id="context-instructions-nested" defaultIsOpen={false} trigger={<Text weight="semibold">AGENTS.md files in subfolders</Text>}>
              <VStack gap={1}>
                <Text type="supporting" display="block">Agents read the nearest one before they change files below it.</Text>
                <Text as="div" display="block" id="context-instructions-paths" tabIndex={0} aria-label="AGENTS.md files in subfolders" style={PRE}>{c.instructionsPaths}</Text>
              </VStack>
            </Collapsible>
          )}
          <CheckboxInput id="context-cross" label="Share context between the chats of this project" description={c.cross.hint} value={c.cross.checked}
            isDisabled={c.cross.disabled} onChange={(on) => store.setCross(on)} />
          <StatusLine id="context-cross-status" text={c.cross.status.text} tone={c.cross.status.tone} />
          <VStack gap={1}>
            <TextArea id="context-notes" label="Project notes" description="standing preferences for every chat of this project" value={c.notes.value} rows={6}
              htmlMaxLength={16000} onChange={store.setNotes} isDisabled={c.notes.disabled} status={c.notes.invalid ? { type: 'error' } : undefined}
              aria-describedby="context-notes-hint context-notes-count" />
            <HStack gap={2} hAlign="end" vAlign="center">
              <span className="dictate" data-dictate="context-notes" hidden />
              <Text type="supporting" id="context-notes-count">{c.notes.count}</Text>
            </HStack>
            <Text type="supporting" display="block" id="context-notes-hint">
              The Team planner gets them in full while they fit in half of its budget, below the request it comes with; other roles and Pipeline chats get a shortened copy. Empty clears them.
            </Text>
          </VStack>
          {c.notes.error && <Text as="p" display="block" id="context-notes-error" role="alert" style={ERROR}>{c.notes.error}</Text>}
          <HStack gap={2} hAlign="end" vAlign="center" wrap="wrap">
            <StatusLine id="context-notes-status" text={c.notes.status.text} tone={c.notes.status.tone} />
            {c.notes.undo && <Button id="context-notes-undo" size="sm" label="Undo changes" onClick={store.undoNotes} />}
            <Button id="context-notes-save" size="sm" type="submit" variant="primary" label="Save notes" isDisabled={c.notes.saveDisabled} />
          </HStack>
        </VStack>
      </form>
    </VStack>
  );
}

export function ContextDrawer({ store }) {
  const s = useStore(store);
  useEffect(() => {
    if (!s.open || !s.focus.to) return;
    requestAnimationFrame(() => (s.focus.to === 'close' ? document.querySelector('#context-dialog [data-close]') : control(s.focus.to))?.focus());
  }, [s.open, s.focus.seq]);
  // Escape leaves the inline confirmation first, then the drawer (asking first over unsaved changes)
  const close = (open) => { if (!open) store.escape(); };
  return (
    <Drawer isOpen={s.open} onOpenChange={close} label="Context" width={720} id="context-dialog" purpose="form">
      <Layout
        header={<DrawerHeader title={<>Context <Text type="supporting" id="context-chat">{s.chat}</Text></>} onOpenChange={(open) => { if (!open) store.requestClose(); }} hasDivider />}
        content={(
          <LayoutContent padding={4}>
            <VStack gap={4} id="context-body" aria-busy={s.busy}>
              <Text type="supporting" display="block">
                What the next turn of this chat receives along with its request: your project notes, other chats of this project, and this chat's earlier turns. It is built from what is saved on disk and is advisory only. The new request always takes precedence, and nothing here carries over approvals, checks or evidence.
              </Text>
              {s.error && <Text as="p" display="block" id="context-error" role="alert" style={ERROR}>{s.error}</Text>}
              {s.retry && <HStack id="context-retry-row"><Button id="context-retry" size="sm" label="Try again" onClick={store.retry} /></HStack>}
              {s.empty && <Text type="supporting" display="block" id="context-empty">{s.empty}</Text>}
              {s.content && <Content c={s.content} store={store} />}
            </VStack>
          </LayoutContent>
        )}
        footer={(
          <LayoutFooter hasDivider padding={3}>
            <HStack gap={2} hAlign="between" vAlign="center">
              <Text type="supporting" id="context-foot">{s.foot}</Text>
              <Button label="Close" data-close onClick={() => store.requestClose()} />
            </HStack>
          </LayoutFooter>
        )}
      />
    </Drawer>
  );
}

// The Skills drawer of a project (docs/guide/skills.md): the state of Pipeline skill learning, the switch, the
// skills with their evidence and actions, the open gaps and the history with Roll back. Rendered from
// public/js/skills-store.js. Skill titles, bodies, reasons, journal values and gap details are model text: only ever
// a text child here, never markup or a link.
import { Button } from '@astryxdesign/core/Button';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { Drawer, DrawerHeader } from '@astryxdesign/core/Drawer';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { Layout, LayoutContent, LayoutFooter } from '@astryxdesign/core/Layout';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { Token } from '@astryxdesign/core/Token';
import { VStack } from '@astryxdesign/core/VStack';
import { useStore } from '../use-store.js';

const ERROR = { color: 'var(--color-text-error)' };
const PRE = { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' };

function Section({ id, title, hint, children }) {
  return (
    <VStack gap={2} as="section" aria-labelledby={`${id}-title`}>
      <Heading level={3}><span id={`${id}-title`}>{title}</span>{hint && <Text type="supporting"> {hint}</Text>}</Heading>
      {children}
    </VStack>
  );
}

function Skill({ k, store }) {
  return (
    <VStack gap={1} as="li" data-skill={k.id} data-status={k.status}>
      <HStack gap={2} vAlign="center" wrap="wrap">
        <Text weight="semibold" style={PRE}>{k.title}</Text>
        <Token size="sm" label={k.status} />
        {k.locked && <Token size="sm" label="locked" />}
        <Text type="code">{k.id}</Text>
      </HStack>
      {k.reason && <Text type="supporting" display="block" style={PRE}>{`Retired: ${k.reason}`}</Text>}
      <Text type="supporting" display="block" style={PRE} data-part="where">{k.where}</Text>
      <Text display="block" style={{ ...PRE, borderInlineStart: '2px solid var(--color-border-emphasized)', paddingInlineStart: 'var(--spacing-2)' }} data-part="body">{k.body}</Text>
      <Text type="code" display="block" data-part="evidence">{k.evidence}</Text>
      {k.actions.length > 0 && (
        <HStack gap={2} wrap="wrap" role="group" aria-label={`Actions for skill ${k.id}`}>
          {k.actions.map((a) => (
            <Button key={a.name} size="sm" label={a.label} data-act={a.name} isDisabled={a.disabled}
              aria-haspopup={a.name === 'disable' ? 'dialog' : undefined} onClick={() => store[a.name](k.id)} />
          ))}
        </HStack>
      )}
    </VStack>
  );
}

function Content({ c, store }) {
  const sw = c.switch, h = c.history;
  return (
    <VStack gap={4} id="skills-content">
      <Section id="skills-state" title="State">
        <Text display="block" id="skills-state-line">{c.state.text}</Text>
        <Text type="supporting" display="block" id="skills-state-meta">{c.state.meta}</Text>
        {c.state.counts && <Text type="code" display="block" id="skills-counts">{c.state.counts}</Text>}
        {c.state.last && <Text display="block" id="skills-last-learn" style={c.state.lastFailed ? { ...PRE, ...ERROR } : PRE}>{c.state.last}</Text>}
      </Section>
      <Section id="skills-switch" title="Learning">
        <HStack gap={2} vAlign="end" wrap="wrap">
          <Selector id="skills-mode" label="Mode" options={sw.modes.map((m) => ({ value: m.value, label: m.label, description: m.meaning }))} value={sw.mode}
            isDisabled={sw.disabled} onChange={(v) => store.setMode(v)} />
          <Button id="skills-on" size="sm" variant="primary" label={sw.onLabel} isDisabled={sw.onDisabled} onClick={store.turnOn} />
          {sw.offShown && <Button id="skills-off" size="sm" label={sw.offLabel} aria-haspopup="dialog" isDisabled={sw.disabled} onClick={store.turnOff} />}
        </HStack>
        <Text type="supporting" display="block" id="skills-mode-meaning">{sw.meaning}</Text>
        <Text type="supporting" display="block" id="skills-cost">{sw.cost}</Text>
      </Section>
      <Section id="skills-list" title="Skills">
        {c.skillsEmpty && <Text type="supporting" display="block" id="skills-empty">{c.skillsEmpty}</Text>}
        <VStack gap={4} as="ul" id="skills-items" aria-labelledby="skills-list-title">
          {c.skills.map((k) => <Skill key={k.id} k={k} store={store} />)}
        </VStack>
        {c.retired.length > 0 && (
          <Collapsible trigger={<Text type="supporting" id="skills-retired-label">{c.retiredLabel}</Text>} defaultIsOpen={false}>
            <VStack gap={4} as="ul" id="skills-retired" aria-labelledby="skills-retired-label">
              {c.retired.map((k) => <Skill key={k.id} k={k} store={store} />)}
            </VStack>
          </Collapsible>
        )}
      </Section>
      <Section id="skills-gaps" title="Open gaps">
        {c.gaps.length ? (
          <VStack gap={1} as="ul" id="skills-gap-list" aria-labelledby="skills-gaps-title">
            {c.gaps.map((g, i) => <Text key={i} as="li" type="code" display="block" style={PRE}>{g}</Text>)}
          </VStack>
        ) : <Text type="supporting" display="block" id="skills-gap-list">none</Text>}
      </Section>
      <Section id="skills-history" title="History">
        {!h.available ? <Text type="supporting" display="block" id="skills-history-note">{h.note}</Text> : (
          <Collapsible trigger={<Text type="supporting">Journal, latest 20 changes</Text>} isOpen={h.open} onOpenChange={(open) => store.toggleHistory(open)}>
            <VStack gap={2} id="skills-history-body">
              {h.loading && <Text type="supporting" display="block">Loading...</Text>}
              {h.error && <Text display="block" role="alert" id="skills-history-error" style={ERROR}>{h.error}</Text>}
              {h.empty && <Text type="supporting" display="block">{h.empty}</Text>}
              <VStack gap={0.5} as="ol" id="skills-journal" aria-label="Journal, newest first">
                {h.rows.map((r, i) => <Text key={i} as="li" type="code" display="block" style={PRE}>{r.text}</Text>)}
              </VStack>
              <HStack gap={2} vAlign="end" wrap="wrap">
                {h.choices.length > 0 && <Selector id="skills-rollback-to" label="Earlier revision" options={h.choices} value={h.to} isDisabled={h.rollbackDisabled} onChange={(v) => store.setRollbackTo(v)} />}
                <Button id="skills-rollback" size="sm" label="Roll back..." aria-haspopup="dialog" isDisabled={h.rollbackDisabled} onClick={store.rollback} />
              </HStack>
              <Text type="supporting" display="block">A rollback is itself a new revision and can be rolled back.</Text>
            </VStack>
          </Collapsible>
        )}
      </Section>
    </VStack>
  );
}

export function SkillsDrawer({ store }) {
  const s = useStore(store);
  const close = (open) => { if (!open) store.close(); };
  return (
    <Drawer isOpen={s.open} onOpenChange={close} label={`Skills ${s.project}`.trim()} width={720} id="skills-dialog" purpose="form">
      <Layout
        header={<DrawerHeader title={<>Skills <Text type="supporting" id="skills-project">{s.project}</Text></>} onOpenChange={close} hasDivider />}
        content={(
          <LayoutContent padding={4}>
            <VStack gap={4} id="skills-body" aria-busy={s.busy || s.loading}>
              <Text type="supporting" display="block" id="skills-intro">
                What the Pipeline has learned in this project: short instructions tested against its own recorded runs. Skills are advisory; they never skip checks, reviews or approvals.
              </Text>
              {s.error && <Text as="p" display="block" id="skills-error" role="alert" style={ERROR}>{s.error}</Text>}
              {s.retry && <HStack><Button id="skills-retry" size="sm" label="Try again" onClick={store.retry} /></HStack>}
              <Text as="p" display="block" id="skills-status" role="status" aria-live="polite">{s.status}</Text>
              {s.content && <Content c={s.content} store={store} />}
            </VStack>
          </LayoutContent>
        )}
        footer={(
          <LayoutFooter hasDivider padding={3}>
            <HStack gap={2} hAlign="end"><Button label="Close" data-close onClick={() => store.close()} /></HStack>
          </LayoutFooter>
        )}
      />
    </Drawer>
  );
}

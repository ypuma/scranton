// Tool calls waiting for a human, one card per call, docked under the answer panel: who asks and how long is left,
// what the call does with its arguments, a request_access card's reason, warnings and grants, the answer buttons and
// the state of the answer. Rendered from approval-panel.js; model text is only ever a text child.
import { useEffect } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { HStack } from '@astryxdesign/core/HStack';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { StatusLine } from '../status-line.jsx';
import { useStore } from '../use-store.js';

const SLOT = { margin: 'var(--s3) var(--gutter) 0' };
const ARGS = {
  margin: 0, maxHeight: '10.5em', overflow: 'auto', padding: 'var(--spacing-3) var(--spacing-4)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
  fontFamily: 'var(--font-family-code)', background: 'var(--color-background-muted)', borderRadius: 'var(--radius-element)',
};
// the one inverted mark of a critical state: grayscale, no hue
const MARK = { padding: '0 var(--spacing-2)', borderRadius: 'var(--radius-element)', background: 'var(--color-text-primary)', color: 'var(--color-background-body)', whiteSpace: 'nowrap' };

function Approval({ c, store }) {
  const x = c.access;
  // a protected path (credentials, Scranton's own state) is set off by the strongest border
  const card = { ...(x?.protected ? { borderColor: 'var(--color-text-primary)' } : null) };
  return (
    <li data-approval={c.key} data-late={String(c.late)} data-tool={x ? 'access' : undefined} data-protected={x?.protected || undefined}>
    <Card padding={4} style={card}>
      <VStack gap={2}>
        <HStack gap={2} vAlign="center" wrap="wrap">
          <Text size="xsm" weight="semibold" style={MARK}>{c.badge}</Text>
          <Text weight="semibold" style={{ overflowWrap: 'anywhere', minWidth: 0 }}>{c.who}</Text>
          <Text type="supporting" style={{ marginLeft: 'auto' }} weight={c.late ? 'semibold' : undefined}>{c.left}</Text>
        </HStack>
        <Text as="p" display="block" style={{ margin: 0 }}>{c.title}</Text>
        <Text type="supporting">{c.label}</Text>
        <Text as="div" display="block" tabIndex={0} aria-label={c.label} style={ARGS}>{c.args}</Text>
        {x?.asked && <Text as="p" type="supporting" display="block" style={{ margin: 0 }}>{x.asked}</Text>}
        {x && (
          <>
            <Text type="supporting">Reason</Text>
            <Text as="p" display="block" style={{ margin: 0, maxWidth: '72ch', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{x.reason}</Text>
            {x.warnings.length > 0 && (
              <VStack as="ul" gap={1} aria-label="Warnings" style={{ listStyle: 'none', margin: 0, paddingLeft: 'var(--spacing-3)', borderLeft: '2px solid var(--color-text-primary)' }}>
                {x.warnings.map((w) => <li key={w}><Text weight="semibold" style={{ overflowWrap: 'anywhere' }}>{w}</Text></li>)}
              </VStack>
            )}
          </>
        )}
        {!c.done && (
          <HStack gap={2} wrap="wrap" role="group" aria-label={c.actionsLabel}>
            {x ? (
              <>
                {/* the grant asked for leads; reading only is always offered next to it */}
                <Button label="Allow read" data-verdict="read" variant={x.mode === 'read' ? 'primary' : undefined} isDisabled={c.disabled} onClick={() => store.decide(c.key, 'read')} />
                {x.write && <Button label="Allow write" data-verdict="write" variant={x.mode === 'write' ? 'primary' : undefined} isDisabled={c.disabled} onClick={() => store.decide(c.key, 'write')} />}
              </>
            ) : <Button label="Approve" data-verdict="approve" variant="primary" isDisabled={c.disabled} onClick={() => store.decide(c.key, 'approve')} />}
            <Button label="Deny" data-verdict="deny" isDisabled={c.disabled} onClick={() => store.decide(c.key, 'deny')} />
          </HStack>
        )}
        <StatusLine text={c.status.text} tone={c.status.tone} />
      </VStack>
    </Card>
    </li>
  );
}

export function Approvals({ store }) {
  const s = useStore(store);
  useEffect(() => {
    if (!s.focus.to) return;
    requestAnimationFrame(() => document.querySelector(`[data-approval="${CSS.escape(s.focus.to)}"] button:not([disabled])`)?.focus());
  }, [s.focus.seq]);
  if (!s.cards.length) return null;
  return (
    <section className="approvals" id="approvals" aria-labelledby="approvals-title" style={SLOT}>
      <h2 className="sr-only" id="approvals-title" tabIndex={-1}>Tool calls waiting for your approval</h2>
      <VStack as="ul" gap={3} id="approvals-list" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {s.cards.map((c) => <Approval key={c.key} c={c} store={store} />)}
      </VStack>
    </section>
  );
}

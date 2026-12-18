// Tool calls waiting for a human, one card per call, docked under the answer panel: who asks and how long is left,
// what the call does with its arguments, a request_access card's reason, warnings and grants, the answer buttons and
// the state of the answer. Rendered from approval-panel.js; model text is only ever a text child.
import { useEffect } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { ReviewText, ProposedChange } from './review.jsx';
import { HStack } from '@astryxdesign/core/HStack';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { StatusLine } from '../status-line.jsx';
import { useStore } from '../use-store.js';

function Approval({ c, store }) {
  const x = c.access;
  return (
    <li tabIndex={-1} aria-label={c.who + ' · ' + c.title} data-approval={c.key} data-late={String(c.late)}
      data-tool={x ? 'access' : undefined} data-protected={x?.protected || undefined}>
      <VStack gap={3} className="approval-body">
        <HStack gap={2} vAlign="center" wrap="wrap" className="approval-head">
          <strong className="approval-mark">{c.badge}</strong>
          <Text weight="semibold">{c.who}</Text>
          <small>{c.left}</small>
        </HStack>
        <HStack vAlign="center" wrap="wrap" gap={2} className="approval-title">
          <h3>{c.title}</h3>
          {c.position && <small title={c.step}>{c.position}</small>}
        </HStack>
        <ReviewText label={c.label} value={c.review?.target ?? c.args} />
        {c.priorUnknown && <Text weight="semibold" display="block" role="alert">An earlier call to this tool may have completed. Check the server before approving.</Text>}
        {c.mcp && <Text type="supporting" display="block">This server receives the arguments above. Scranton cannot undo its actions.</Text>}
        {x?.asked && <Text as="p" type="supporting" display="block">{x.asked}</Text>}
        {x && <ReviewText label="Reason" value={c.review?.reason ?? x.reason} />}
        {x?.warnings.length > 0 && (
          <VStack as="ul" gap={1} aria-label="Warnings" className="approval-warnings">
            {x.warnings.map(w => <li key={w}><Text weight="semibold">{w}</Text></li>)}
          </VStack>
        )}
        <ProposedChange review={c.review} />
        {!c.done && (
          <HStack gap={2} wrap="wrap" role="group" className="approval-actions" aria-label={c.actionsLabel}>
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
        {c.status.text && <StatusLine text={c.status.text} tone={c.status.tone} />}
      </VStack>
    </li>
  );
}

export function Approvals({ store }) {
  const s = useStore(store);
  useEffect(() => {
    if (!s.focus.to) return;
    const frame = requestAnimationFrame(() => document.querySelector(`[data-approval="${CSS.escape(s.focus.to)}"]`)?.focus());
    return () => cancelAnimationFrame(frame);
  }, [s.focus.seq]);
  if (!s.cards.length && !s.notices?.length) return null;
  const waiting = s.cards.filter(c => !c.done).length;
  return (
    <section className="approvals" id="approvals" aria-labelledby="approvals-title">
      <h2 className="approvals-title" id="approvals-title" tabIndex={-1}>
        {waiting ? `${waiting} tool ${waiting === 1 ? 'call' : 'calls'} waiting for approval` : 'Tool decisions'}
      </h2>
      {s.notices?.map(n => (
        <HStack key={n.key} className="approval-notice" as="aside" gap={2} hAlign="between" vAlign="center" wrap="wrap" aria-label="Tool decision">
          <VStack gap={1}>
            <Text weight="semibold">{n.label}</Text>
            <StatusLine text={n.text} tone="error" live={false} />
          </VStack>
          <Button size="sm" label="Dismiss" aria-label={'Dismiss decision for ' + n.label} onClick={() => store.dismiss(n.key)} />
        </HStack>
      ))}
      <VStack as="ul" gap={3} id="approvals-list">
        {s.cards.map((c) => <Approval key={c.key} c={c} store={store} />)}
      </VStack>
    </section>
  );
}

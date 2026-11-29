// The shared confirm dialog: a question, what OK does, and the error that keeps it open. Rendered from
// confirm-store.js; Cancel has focus first, so Enter never confirms by accident.
import { useEffect, useRef } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { HStack } from '@astryxdesign/core/HStack';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { useStore } from '../use-store.js';

export function ConfirmDialog({ store }) {
  const q = useStore(store);
  const cancel = useRef(null);
  useEffect(() => {
    if (q.open) requestAnimationFrame(() => cancel.current?.focus());
  }, [q.open, q.title]);
  return (
    <Dialog isOpen={q.open} onOpenChange={(open) => { if (!open) store.cancel(); }} width={440} padding={0} id="confirm-dialog"
      aria-labelledby="confirm-title" aria-describedby="confirm-detail">
      <VStack paddingInline={4} paddingBlockStart={4} paddingBlockEnd={3}><DialogHeader title={<span id="confirm-title">{q.title}</span>} hasDivider={false} /></VStack>
      <VStack gap={4} paddingInline={4} paddingBlockEnd={4}>
        <Text as="p" display="block" id="confirm-detail">{q.detail}</Text>
        {q.error && <Text as="p" display="block" id="confirm-error" role="alert" style={{ color: 'var(--color-text-error)' }}>{q.error}</Text>}
        <HStack gap={2} hAlign="end">
          <Button ref={cancel} id="confirm-cancel" label="Cancel" onClick={store.cancel} />
          <Button id="confirm-ok" label={q.ok || 'OK'} variant="primary" isLoading={q.busy} onClick={store.accept} />
        </HStack>
      </VStack>
    </Dialog>
  );
}

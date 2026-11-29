// New project, Rename and Remove from the sidebar: one small form in a dialog, rendered from form-dialog-store.js.
// Enter submits; an error keeps the dialog open with the field it is about marked and focused.
import { useEffect } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { HStack } from '@astryxdesign/core/HStack';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VStack } from '@astryxdesign/core/VStack';
import { StatusLine } from '../status-line.jsx';
import { useStore } from '../use-store.js';

// focus targets of the store, as element ids of this view
const FOCUS = { name: 'p-name', folder: 'p-folder', browse: 'p-browse', value: 'rn-input', 'value-select': 'rn-input' };
const PREFIX = { project: 'p', rename: 'rn', remove: 'rm' };

function input(id) {
  const el = document.getElementById(id);
  return el?.matches('input, textarea, button') ? el : el?.querySelector('input, textarea') ?? el;
}

function ProjectFields({ d, store, browse }) {
  const f = d.fields;
  const noFolder = !f.folder.trim();
  return (
    <>
      <TextInput id="p-name" label="Name" value={f.name} onChange={(v) => store.setField('name', v)} autoComplete="off" hasSpellCheck={false}
        status={d.invalid === 'name' ? { type: 'error' } : undefined} />
      <VStack gap={1}>
        <HStack gap={2} vAlign="end">
          <TextInput id="p-folder" label="Folder" isOptional value={f.folder} onChange={(v) => store.setField('folder', v)}
            placeholder="C:\Users\you\code\app" autoComplete="off" autoCapitalize="off" hasSpellCheck={false}
            status={d.invalid === 'folder' ? { type: 'error' } : undefined}
            aria-describedby="p-folder-hint p-browse-status" containerStyle={{ flex: 1, minWidth: 0 }} />
          <Button id="p-browse" label="Browse..." title={d.browse?.title} aria-disabled={!d.browse?.enabled}
            aria-describedby="p-browse-status" onClick={browse} />
        </HStack>
        <Text type="supporting" display="block" id="p-folder-hint">{d.hint}</Text>
        <StatusLine id="p-browse-status" text={d.note.text} tone={d.note.tone} />
      </VStack>
      <CheckboxInput id="p-create" label="Create the folder if it does not exist" value={f.create && !noFolder} isDisabled={noFolder}
        onChange={(v) => store.setField('create', v)} />
    </>
  );
}

export function FormDialog({ store, browse }) {
  const d = useStore(store);
  const prefix = PREFIX[d.kind] ?? 'fd';
  useEffect(() => {
    const id = d.focus.to === 'cancel' ? `${prefix}-cancel` : FOCUS[d.focus.to];
    if (!d.open || !id) return;
    requestAnimationFrame(() => {
      const el = input(id);
      el?.focus();
      if (d.focus.to === 'value-select') el?.select?.();
    });
  }, [d.open, d.focus.seq]);
  return (
    <Dialog isOpen={d.open} onOpenChange={(open) => { if (!open) store.close(); }} width={480} purpose="form" padding={0}
      id={`${d.kind === 'project' ? 'project' : d.kind || 'form'}-dialog`}>
      <form noValidate id={`${d.kind || 'form'}-form`} onSubmit={(ev) => { ev.preventDefault(); store.submit(); }}>
        <VStack paddingInline={4} paddingBlockStart={4} paddingBlockEnd={3}><DialogHeader title={<span id={`${prefix}-title`}>{d.title}</span>} hasDivider={false} /></VStack>
        <VStack gap={4} paddingInline={4} paddingBlockEnd={4}>
          {d.detail && <Text as="p" display="block" id={`${prefix}-detail`}>{d.detail}</Text>}
          {d.kind === 'project' && <ProjectFields d={d} store={store} browse={browse} />}
          {d.kind === 'rename' && (
            <TextInput id="rn-input" label={d.label} value={d.fields.value ?? ''} onChange={(v) => store.setField('value', v)}
              autoComplete="off" hasSpellCheck={false} />
          )}
          {d.kind === 'remove' && 'history' in d.fields && (
            <CheckboxInput id="rm-history" label="Also delete the chat history" value={d.fields.history}
              description="Scranton's own records only; the project folder and its files are never touched"
              onChange={(v) => store.setField('history', v)} />
          )}
          {d.error && <Text as="p" display="block" id={`${prefix}-error`} role="alert" style={{ color: 'var(--color-text-error)' }}>{d.error}</Text>}
          <HStack gap={2} hAlign="end">
            <Button id={`${prefix}-cancel`} label="Cancel" onClick={() => store.close()} />
            <Button id={`${prefix}-submit`} type="submit" variant="primary" label={d.submitLabel || 'OK'} isLoading={d.busy} isDisabled={d.waiting} />
          </HStack>
        </VStack>
      </form>
    </Dialog>
  );
}

// New project, Rename and Remove from the sidebar: one small form in a dialog, rendered from form-dialog-store.js.
// Only an explicit press can remove data. Validation focuses the field with the error.
import { isMac } from '/js/platform.js';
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
        isDisabled={d.busy} aria-describedby={d.invalid === 'name' ? 'p-error' : undefined} status={d.invalid === 'name' ? { type: 'error' } : undefined} />
      <VStack gap={1}>
        <HStack className="folder-entry" gap={2} vAlign="end">
          <TextInput id="p-folder" label="Folder" isOptional value={f.folder} onChange={(v) => store.setField('folder', v)}
            placeholder={isMac() ? '/Users/you/Projects/app' : 'Path to your project'} autoComplete="off" autoCapitalize="off" hasSpellCheck={false}
            status={d.invalid === 'folder' ? { type: 'error' } : undefined}
            isDisabled={d.busy} aria-describedby="p-folder-hint p-browse-status" aria-errormessage={d.invalid === 'folder' ? 'p-error' : undefined} />
          <Button id="p-browse" label="Browse…" isDisabled={d.busy} title={d.browse?.title} aria-disabled={!d.browse?.enabled}
            aria-describedby="p-browse-status" onClick={browse} />
        </HStack>
        <Text type="supporting" display="block" id="p-folder-hint">{d.hint}</Text>
        <StatusLine id="p-browse-status" text={d.note.text} tone={d.note.tone} />
      </VStack>
      <CheckboxInput id="p-create" label="Create the folder if it does not exist" value={f.create && !noFolder} isDisabled={noFolder || d.busy}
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
    const frame = requestAnimationFrame(() => {
      const el = input(id);
      el?.focus();
      if (d.focus.to === 'value-select') el?.select?.();
    });
    return () => cancelAnimationFrame(frame);
  }, [d.open, d.focus.seq]);
  const remove = d.kind === 'remove';
  const cancel = () => { if (!d.busy) store.close(); };
  const submit = ev => {
    ev.preventDefault();
    if (!remove) store.submit();
  };
  const label = remove && d.fields.history ? 'Remove project and history' : d.submitLabel || 'OK';
  return (
    <Dialog isOpen={d.open} onOpenChange={(open) => { if (!open) cancel(); }} width={480} purpose={d.busy ? 'required' : 'form'} padding={0}
      className="workspace-prompt" aria-labelledby={prefix + '-title'} aria-describedby={d.detail ? prefix + '-detail' : undefined}
      id={`${d.kind === 'project' ? 'project' : d.kind || 'form'}-dialog`}>
      <form noValidate id={`${d.kind || 'form'}-form`} onSubmit={submit} aria-busy={d.busy}>
        <VStack paddingInline={4} paddingBlockStart={4} paddingBlockEnd={3}><DialogHeader title={<strong id={`${prefix}-title`}>{d.title}</strong>} hasDivider={false} /></VStack>
        <VStack gap={4} paddingInline={4} paddingBlockEnd={4}>
          {d.detail && <Text as="p" display="block" id={`${prefix}-detail`}>{d.detail}</Text>}
          {d.kind === 'project' && <ProjectFields d={d} store={store} browse={browse} />}
          {d.kind === 'rename' && (
            <TextInput id="rn-input" label={d.label} value={d.fields.value ?? ''} onChange={(v) => store.setField('value', v)}
              isDisabled={d.busy} aria-describedby={d.error ? 'rn-error' : undefined} autoComplete="off" hasSpellCheck={false} />
          )}
          {d.kind === 'remove' && 'history' in d.fields && (
            <CheckboxInput id="rm-history" label="Also delete the chat history" value={d.fields.history} isDisabled={d.busy}
              description="This deletes Scranton’s own records. Files in the project folder stay in place."
              onChange={(v) => store.setField('history', v)} />
          )}
          {d.error && <Text as="p" display="block" id={`${prefix}-error`} role="alert">{d.error}</Text>}
          <HStack className="prompt-actions" gap={2} hAlign="end" wrap="wrap">
            <Button id={`${prefix}-cancel`} label="Cancel" isDisabled={d.busy} onClick={cancel} />
            <Button id={`${prefix}-submit`} type={remove ? 'button' : 'submit'} variant="primary" label={label}
              onClick={remove ? store.submit : undefined} isLoading={d.busy} isDisabled={d.waiting || d.busy} />
          </HStack>
        </VStack>
      </form>
    </Dialog>
  );
}

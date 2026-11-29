// The Agents drawer: one row per agent with its keywords, tools, model and prompt source, and the prompt editor,
// an agent's settings and New agent opening in place one at a time. Rendered from agents-store.js; the store says
// where focus goes, this view finds the element. Each free-text field keeps its mic host (dictation.js).
import { useEffect } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Divider } from '@astryxdesign/core/Divider';
import { Drawer, DrawerHeader } from '@astryxdesign/core/Drawer';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { Layout, LayoutContent, LayoutFooter } from '@astryxdesign/core/Layout';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Token } from '@astryxdesign/core/Token';
import { VStack } from '@astryxdesign/core/VStack';
import { StatusLine } from '../status-line.jsx';
import { useStore } from '../use-store.js';

const ERROR = { color: 'var(--color-text-error)' };
const TOOLS = ['read', 'grep', 'find', 'ls', 'bash'];
// a Selector shows its placeholder for an empty value; Automatic is the empty choice
const AUTO = '__automatic';
const toSelector = (options) => options.map((o) => (o.type === 'section' ? { ...o, options: toSelector(o.options) } : { ...o, value: o.value || AUTO }));
const fromSelector = (v) => (v === AUTO || v == null ? '' : v);

const byId = (id) => document.getElementById(id);
const control = (id) => {
  const el = byId(id);
  return el?.matches('input, textarea, button') ? el : el?.querySelector('input, textarea, button') ?? el;
};
const usable = (el) => el && el.isConnected && !el.closest('[hidden]') && el.getAttribute('aria-disabled') !== 'true' && !el.disabled;
const rowButton = (id, part) => document.querySelector(`[data-row="${CSS.escape(id)}"] [data-part="${part}"]`);
const FIELD_IDS = {
  'settings-title': 'settings-role-title', 'settings-passKeyword': 'settings-pass', 'settings-failKeyword': 'settings-fail', 'settings-tools': 'settings-tool-read',
  'create-title': 'create-role-title', 'create-passKeyword': 'create-pass', 'create-failKeyword': 'create-fail', 'create-tools': 'create-tool-read',
};

function focusTarget(to) {
  if (!to) return null;
  const [kind, id, what] = to.split(':');
  const close = () => document.querySelector('#agents-dialog [data-close]');
  if (kind === 'row') {
    const part = what === 'settings-or-status' ? 'settings' : what;
    return [rowButton(id, part), what === 'settings-or-status' ? byId('agents-status') : null].find(usable) ?? byId('agents-status');
  }
  if (to === 'close') return close();
  if (to === 'status') return byId('agents-status');
  return control(FIELD_IDS[to] ?? to);
}

// a keyword, a tool list or a model line of a row, read whole by screen readers
function AgentRow({ r, store, children }) {
  return (
    <VStack gap={2} as="li" data-row={r.id} data-source={r.promptSource} data-builtin={String(r.builtin)}>
      <HStack gap={2} vAlign="center" wrap="wrap">
        <Text weight="semibold" data-part="name">{r.name}</Text>
        <Text type="supporting" data-part="title">{r.title}</Text>
        <Token size="sm" label={r.source.text} data-part="source" data-tone={r.source.tone || undefined} />
        <Text type="supporting" data-part="kind">{r.kind}</Text>
      </HStack>
      <VStack gap={1}>
        <VStack gap={0} data-part="about">
          {r.description && <Text type="supporting" display="block">{r.description}</Text>}
          <Text type="supporting" size="xsm" display="block" data-part="id">id <Text type="code">{r.id}</Text></Text>
        </VStack>
        <HStack gap={1} wrap="wrap" data-part="keywords" aria-label={`Keywords ${r.keywords.join(', ')}`}>
          {r.keywords.map((k) => <Token key={k} size="sm" label={k} />)}
        </HStack>
        <Text type="code" display="block" data-part="tools" title={r.tools ? `Tools: ${r.tools}` : undefined}>{r.tools}</Text>
        <Text type="supporting" display="block" data-part="model" title={`Model: ${r.model}`}>{r.model}</Text>
      </VStack>
      <HStack gap={2}>
        <Button size="sm" data-part="edit" label={r.edit.label} aria-label={r.edit.aria} aria-controls="prompt-panel" aria-expanded={r.edit.open}
          isDisabled={r.edit.disabled} onClick={() => store.toggleEditor(r.id)} />
        <Button size="sm" data-part="settings" label="Settings" aria-label={r.settings.aria} aria-controls="settings-panel" aria-expanded={r.settings.open}
          isDisabled={r.settings.disabled} onClick={() => store.toggleSettings(r.id)} />
      </HStack>
      {children}
    </VStack>
  );
}

// Escape leaves the form first, not the whole drawer
const escapeTo = (close, extra) => (ev) => {
  if (ev.key === 'Escape') {
    ev.preventDefault();
    ev.stopPropagation();
    close();
  } else extra?.(ev);
};

function PromptEditor({ p, store }) {
  return (
    <form id="prompt-panel" noValidate aria-labelledby="prompt-title" onSubmit={(ev) => { ev.preventDefault(); store.savePrompt(); }}
      onKeyDown={escapeTo(store.closeEditor, (ev) => {
        if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
          ev.preventDefault();
          store.savePrompt();
        }
      })}>
      <VStack gap={2}>
        <HStack gap={2} hAlign="between" vAlign="center">
          <Heading level={4}><span id="prompt-title">{p.title}</span></Heading>
          <Text type="code" id="prompt-count" data-tone={p.count.tone || undefined} style={p.count.tone ? ERROR : undefined}>{p.count.text}</Text>
        </HStack>
        {p.note && <Text type="supporting" display="block" id="prompt-note">{p.note}</Text>}
        <TextArea id="prompt-text" label="Prompt text" isLabelHidden value={p.text} onChange={store.setPrompt} rows={16} htmlMaxLength={32768}
          isReadOnly={p.readOnly} isDisabled={p.disabled} hasSpellCheck={false} autoComplete="off" autoCapitalize="off"
          status={p.invalid ? { type: 'error' } : undefined} controlStyle={{ fontFamily: 'var(--font-family-code)' }}
          aria-describedby="prompt-count prompt-note prompt-warning" />
        {p.warning && <Text type="supporting" display="block" id="prompt-warning" style={{ color: 'var(--color-text-warning)' }}>{p.warning}</Text>}
        {p.error && <Text as="p" display="block" id="prompt-error" role="alert" style={ERROR}>{p.error}</Text>}
        <HStack gap={2} hAlign="end" vAlign="center" wrap="wrap">
          <span className="dictate" data-dictate="prompt-text" hidden />
          <StatusLine id="prompt-status" text={p.status.text} tone={p.status.tone} />
          {p.reset && <Button id="prompt-reset" size="sm" label={p.reset.label} isDisabled={p.reset.disabled} onClick={store.resetPrompt} />}
          <Button id="prompt-cancel" size="sm" label={p.cancel.label} isDisabled={p.cancel.disabled} onClick={store.closeEditor} />
          {p.save && <Button id="prompt-save" size="sm" type="submit" variant="primary" label="Save prompt" isDisabled={p.save.disabled} />}
        </HStack>
      </VStack>
    </form>
  );
}

function Tools({ prefix, value, disabled, invalid, set }) {
  return (
    <VStack gap={1} as="fieldset" id={`${prefix}-tools`} aria-label="Tools, read only; at least one">
      <Text type="label">Tools <Text type="supporting">read only; at least one</Text></Text>
      <HStack gap={3} wrap="wrap">
        {TOOLS.map((t) => (
          <CheckboxInput key={t} id={`${prefix}-tool-${t}`} label={t} value={value.includes(t)} isDisabled={disabled}
            onChange={(on) => set('tools', on ? TOOLS.filter((x) => x === t || value.includes(x)) : value.filter((x) => x !== t))}
            status={invalid ? { type: 'error' } : undefined} />
        ))}
      </HStack>
    </VStack>
  );
}

function SettingsForm({ s, store }) {
  const f = s.fields;
  const text = (id, name, label, extra = {}) => (
    <TextInput id={id} label={label} value={f[name]} onChange={(v) => store.setSettings(name, v)} isDisabled={s.disabled} autoComplete="off"
      status={s.invalid === name ? { type: 'error' } : undefined} containerStyle={{ flex: '1 1 10rem' }} {...extra} />
  );
  return (
    <form id="settings-panel" noValidate aria-labelledby="settings-title" onSubmit={(ev) => { ev.preventDefault(); store.saveSettings(); }}
      onKeyDown={escapeTo(store.closeSettings)}>
      <VStack gap={3}>
        <Heading level={4}><span id="settings-title">{s.title}</span></Heading>
        {s.identity && (
          <VStack gap={3} id="settings-identity">
            <HStack gap={2} wrap="wrap">{text('settings-name', 'name', 'Name')}{text('settings-role-title', 'title', 'Title')}</HStack>
            <HStack gap={2} wrap="wrap">
              {text('settings-pass', 'passKeyword', 'Pass keyword', { autoCapitalize: 'characters', hasSpellCheck: false })}
              {text('settings-fail', 'failKeyword', 'Fail keyword', { autoCapitalize: 'characters', hasSpellCheck: false })}
            </HStack>
            <Tools prefix="settings" value={f.tools} disabled={s.disabled} invalid={s.invalid === 'tools'} set={store.setSettings} />
          </VStack>
        )}
        <HStack gap={2} wrap="wrap">
          <VStack gap={1} style={{ flex: "1 1 12rem" }}>
            <Selector id="settings-model" label="Model" options={toSelector(s.modelOptions)} value={f.model || AUTO} isDisabled={s.disabled || s.modelPinned}
              onChange={(v) => store.setSettings('model', fromSelector(v))} status={s.invalid === 'model' ? { type: 'error' } : undefined}
              description={s.modelNote || undefined} />
          </VStack>
          <VStack gap={1} style={{ flex: '1 1 12rem' }}>
            <Selector id="settings-thinking" label="Thinking" options={toSelector(s.thinkingOptions)} value={f.thinking || AUTO}
              isDisabled={s.disabled || s.thinkingPinned} onChange={(v) => store.setSettings('thinking', fromSelector(v))}
              status={s.invalid === 'thinking' ? { type: 'error' } : undefined} description={s.thinkingNote || undefined} />
          </VStack>
        </HStack>
        {s.gate && (
          <VStack gap={1} id="settings-instruction-row">
            <TextArea id="settings-instruction" label="Handoff instruction" description="how the Developer's work is checked" value={f.instruction}
              onChange={(v) => store.setSettings('instruction', v)} rows={5} htmlMaxLength={1000} isDisabled={s.disabled}
              status={s.invalid === 'instruction' ? { type: 'error' } : undefined} aria-describedby="settings-instruction-count" />
            <HStack gap={2} hAlign="end" vAlign="center">
              <span className="dictate" data-dictate="settings-instruction" hidden />
              {s.resetInstruction && <Button id="settings-instruction-reset" size="sm" variant="ghost" label="Reset to default" onClick={store.resetInstruction} />}
              <Text type="code" id="settings-instruction-count" style={s.count.tone ? ERROR : undefined}>{s.count.text}</Text>
            </HStack>
          </VStack>
        )}
        {s.error && <Text as="p" display="block" id="settings-error" role="alert" style={ERROR}>{s.error}</Text>}
        <HStack gap={2} hAlign="end" vAlign="center" wrap="wrap">
          {s.delete && <Button id="settings-delete" size="sm" variant="destructive" label="Delete agent" isDisabled={s.delete.disabled} onClick={store.deleteAgent} />}
          <StatusLine id="settings-status" text={s.status.text} tone={s.status.tone} />
          <Button id="settings-cancel" size="sm" label="Cancel" isDisabled={s.disabled} onClick={store.closeSettings} />
          <Button id="settings-save" size="sm" type="submit" variant="primary" label="Save settings" isDisabled={s.save.disabled} />
        </HStack>
      </VStack>
    </form>
  );
}

function CreateForm({ c, store }) {
  const f = c.fields;
  const text = (id, name, label, extra = {}) => (
    <TextInput id={id} label={label} value={f[name]} onChange={(v) => store.setCreate(name, v)} isDisabled={c.disabled} autoComplete="off"
      status={c.invalid === name ? { type: 'error' } : undefined} containerStyle={{ flex: '1 1 10rem' }} {...extra} />
  );
  return (
    <form id="create-panel" noValidate aria-labelledby="create-title" onSubmit={(ev) => { ev.preventDefault(); store.submitCreate(); }}
      onKeyDown={escapeTo(store.closeCreate)}>
      <VStack gap={3}>
        <Heading level={4}><span id="create-title">New gate agent</span></Heading>
        <Text type="supporting" display="block">A read-only gate that checks the Developer's work after each of its turns. Turn it on for a run under New run, Workflow.</Text>
        <HStack gap={2} wrap="wrap">
          {text('create-id', 'id', 'Id', {
            description: c.idHint.text, status: c.idInvalid ? { type: 'error' } : undefined, autoCapitalize: 'off', hasSpellCheck: false,
            'aria-describedby': 'create-id-hint',
          })}
          {text('create-name', 'name', 'Name')}
        </HStack>
        <span id="create-id-hint" hidden data-tone={c.idHint.tone || undefined}>{c.idHint.text}</span>
        {text('create-role-title', 'title', 'Title', { description: 'what it checks, for example Lint' })}
        <HStack gap={2} wrap="wrap">
          {text('create-pass', 'passKeyword', 'Pass keyword', { isOptional: true, placeholder: c.placeholders.pass, autoCapitalize: 'characters', hasSpellCheck: false })}
          {text('create-fail', 'failKeyword', 'Fail keyword', { isOptional: true, placeholder: c.placeholders.fail, autoCapitalize: 'characters', hasSpellCheck: false })}
        </HStack>
        <VStack gap={1}>
          <TextArea id="create-instruction" label="Handoff instruction" description="what the agent checks" value={f.instruction} rows={4} htmlMaxLength={1000}
            onChange={(v) => store.setCreate('instruction', v)} isDisabled={c.disabled} status={c.invalid === 'instruction' ? { type: 'error' } : undefined}
            aria-describedby="create-instruction-count" />
          <HStack gap={2} hAlign="end" vAlign="center">
            <span className="dictate" data-dictate="create-instruction" hidden />
            <Text type="code" id="create-instruction-count" style={c.count.tone ? ERROR : undefined}>{c.count.text}</Text>
          </HStack>
        </VStack>
        <Tools prefix="create" value={f.tools} disabled={c.disabled} invalid={c.invalid === 'tools'} set={store.setCreate} />
        <HStack gap={2} wrap="wrap">
          <VStack style={{ flex: '1 1 12rem' }}>
            <Selector id="create-model" label="Model" isOptional options={toSelector(c.modelOptions)} value={f.model || AUTO} isDisabled={c.disabled}
              onChange={(v) => store.setCreate('model', fromSelector(v))} status={c.invalid === 'model' ? { type: 'error' } : undefined} />
          </VStack>
          <VStack style={{ flex: '1 1 12rem' }}>
            <Selector id="create-thinking" label="Thinking" options={toSelector(c.thinkingOptions)} value={f.thinking || AUTO} isDisabled={c.disabled}
              onChange={(v) => store.setCreate('thinking', fromSelector(v))} status={c.invalid === 'thinking' ? { type: 'error' } : undefined} />
          </VStack>
        </HStack>
        {c.error && <Text as="p" display="block" id="create-error" role="alert" style={ERROR}>{c.error}</Text>}
        <HStack gap={2} hAlign="end" vAlign="center">
          <StatusLine id="create-status" text={c.status.text} tone={c.status.tone} />
          <Button id="create-cancel" size="sm" label="Cancel" isDisabled={c.disabled} onClick={store.closeCreate} />
          <Button id="create-submit" size="sm" type="submit" variant="primary" label="Create agent" isDisabled={c.disabled} />
        </HStack>
      </VStack>
    </form>
  );
}

export function AgentsDrawer({ store }) {
  const s = useStore(store);
  useEffect(() => {
    if (!s.open || !s.focus.to) return;
    requestAnimationFrame(() => focusTarget(s.focus.to)?.focus());
  }, [s.open, s.focus.seq]);
  const close = (open) => { if (!open) store.requestClose(); };
  return (
    <Drawer isOpen={s.open} onOpenChange={close} label="Agents" width={560} id="agents-dialog" purpose="form">
      <Layout
        header={<DrawerHeader title="Agents" onOpenChange={close} hasDivider />}
        content={(
          <LayoutContent padding={4}>
            <VStack gap={4}>
              <Text type="supporting" display="block">
                Models, handoff instructions and system prompts for all projects. Saved changes apply to new runs; a run in progress keeps its original settings.
              </Text>
              {s.error && <Text as="p" display="block" id="agents-error" role="alert" style={ERROR}>{s.error}</Text>}
              <Text as="p" display="block" id="agents-status" role="status" aria-live="polite" tabIndex={-1}>{s.status}</Text>
              {s.warnings.length > 0 && (
                <VStack gap={1} as="ul" id="agents-warnings" aria-label="Skipped agent settings">
                  {s.warnings.map((w) => <Text key={w} as="li" type="supporting" display="block">{w}</Text>)}
                </VStack>
              )}
              {s.empty && <Text type="supporting" display="block" id="agents-empty">{s.empty}</Text>}
              {s.rows && (
                <VStack gap={4} as="ul" id="agents-list" aria-label="Agent roles">
                  {s.rows.map((r, i) => (
                    <VStack gap={4} key={r.id}>
                      {i > 0 && <Divider />}
                      <AgentRow r={r} store={store}>
                        {s.editor?.for === r.id && <PromptEditor p={s.editor} store={store} />}
                        {s.settings?.for === r.id && <SettingsForm s={s.settings} store={store} />}
                      </AgentRow>
                    </VStack>
                  ))}
                </VStack>
              )}
              {s.createRow && (
                <HStack gap={2} vAlign="center" id="create-row">
                  <Button id="create-open" size="sm" label="New agent" aria-controls="create-panel" aria-expanded={s.createRow.open}
                    isDisabled={s.createRow.disabled} onClick={store.toggleCreate} />
                  {s.createRow.limit && <Text type="supporting" id="create-limit">{s.createRow.limit}</Text>}
                </HStack>
              )}
              {s.create && <CreateForm c={s.create} store={store} />}
            </VStack>
          </LayoutContent>
        )}
        footer={(
          <LayoutFooter hasDivider padding={3}>
            <HStack gap={2} hAlign="between" vAlign="center">
              <Text type="supporting" id="agents-foot">{s.foot}</Text>
              <Button label="Close" data-close onClick={() => store.requestClose()} />
            </HStack>
          </LayoutFooter>
        )}
      />
    </Drawer>
  );
}

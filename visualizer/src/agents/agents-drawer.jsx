// The Agents drawer: one row per agent with its keywords, tools, model and prompt source, and the prompt editor,
// an agent's settings and New agent opening in place one at a time. Rendered from agents-store.js; the store says
// where focus goes, this view finds the element. Each free-text field keeps its mic host (dictation.js).
import { Dictation } from '../shared/dictation.jsx';
import { submitKey, shortcutKey } from '../shared/focus.js';
import { useEffect, useState } from 'react';
import { TOOLS, NAME_MAX, TITLE_MAX, INSTRUCTION_MAX } from '/js/agents.js';
import { DrawerShell, focusField } from '../shared/drawer-shell.jsx';
import { FilterField } from '../shared/filter-field.jsx';
import { Button } from '@astryxdesign/core/Button';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { HStack } from '@astryxdesign/core/HStack';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Token } from '@astryxdesign/core/Token';
import { VStack } from '@astryxdesign/core/VStack';
import { StatusLine } from '../status-line.jsx';
import { useStore } from '../use-store.js';

const invalid = (bad, message) => bad ? { type: 'error', message } : undefined;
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
  reload: 'agents-reload',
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

function AgentRow({ r, store, children }) {
  const active = r.edit.open || r.settings.open;
  return (
    <VStack as="li" gap={2} className="sheet-row" data-row={r.id} data-source={r.promptSource}
      data-builtin={String(r.builtin)} data-active={active || undefined}>
      <HStack className="sheet-row-head" gap={2} vAlign="center" hAlign="between" wrap="wrap">
        <HStack gap={2} wrap="wrap" vAlign="center">
          <strong data-part="name">{r.name}</strong>
          <Text type="supporting" data-part="title">{r.title}</Text>
          {!r.builtin && <Token size="sm" label="Custom" />}
        </HStack>
        <HStack gap={1} wrap="wrap" className="sheet-row-actions">
          <Button size="sm" variant={r.edit.open ? 'secondary' : 'ghost'} data-part="edit" label={r.edit.label} aria-label={r.edit.aria}
            aria-controls={r.edit.open ? 'prompt-panel' : undefined} aria-expanded={r.edit.open}
            isDisabled={r.edit.disabled} onClick={() => store.toggleEditor(r.id)} />
          <Button size="sm" data-part="settings" label="Settings" aria-label={r.settings.aria}
            aria-controls={r.settings.open ? 'settings-panel' : undefined} aria-expanded={r.settings.open}
            isDisabled={r.settings.disabled} onClick={() => store.toggleSettings(r.id)} />
        </HStack>
      </HStack>
      <details className="agent-summary">
        <summary>
          <Text type="supporting" data-part="model" title={r.model}>{r.model}</Text>
          <small>{r.toolCount} {r.toolCount === 1 ? 'tool' : 'tools'}{r.shell && ' · shell'}</small>
          <small data-part="source" data-tone={r.source.tone || undefined}>{r.source.text} prompt</small>
        </summary>
        <VStack gap={2} data-part="about">
          {r.description && <Text type="supporting" display="block">{r.description}</Text>}
          <HStack gap={2} vAlign="center" wrap="wrap">
            <Text type="supporting" size="xsm" display="block" data-part="id">id <Text type="code">{r.id}</Text></Text>
            {r.kind && <small data-part="kind">{r.kind}</small>}
          </HStack>
          <Text type="code" display="block" data-part="tools">{r.tools}</Text>
          <HStack gap={1} wrap="wrap" data-part="keywords" aria-label={`Keywords ${r.keywords.join(', ')}`}>
            {r.keywords.map((k) => <Token key={k} size="sm" label={k} />)}
          </HStack>
        </VStack>
      </details>
      {children}
    </VStack>
  );
}

// Escape leaves the form first, not the whole drawer
const escapeTo = (close, extra) => (ev) => {
  if (!shortcutKey(ev)) return;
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
        if (submitKey(ev)) {
          ev.preventDefault();
          store.savePrompt();
        }
      })}>
      <VStack gap={2}>
        <HStack gap={2} hAlign="between" vAlign="center" wrap="wrap">
          <h4 id="prompt-title">{p.title}</h4>
          <Text type="code" id="prompt-count" data-tone={p.count.tone || undefined}>{p.count.text}</Text>
        </HStack>
        {p.note && <Text type="supporting" display="block" id="prompt-note">{p.note}</Text>}
        <TextArea id="prompt-text" label="Prompt text" isLabelHidden value={p.text} onChange={store.setPrompt} rows={16} htmlMaxLength={32768}
          isReadOnly={p.readOnly} isDisabled={p.disabled} hasSpellCheck={false} autoComplete="off" autoCapitalize="off"
          status={invalid(p.invalid, p.error)}
          aria-describedby="prompt-count prompt-note prompt-warning" />
        {p.warning && <Text type="supporting" display="block" id="prompt-warning" data-tone="warn">{p.warning}</Text>}
        <Dictation target="prompt-text" owner={p.for} />
      </VStack>
    </form>
  );
}

function Tools({ prefix, value, disabled, error, set, original, shell = 'bash' }) {
  const box = (t) => (
    <CheckboxInput key={t} id={`${prefix}-tool-${t}`} label={t === 'bash' ? shell : t} value={value.includes(t)} isDisabled={disabled}
      onChange={(on) => set('tools', on ? TOOLS.filter((x) => x === t || value.includes(x)) : value.filter((x) => x !== t))} />
  );
  const summary = list => list.map(t => t === 'bash' ? shell : t).join(', ') || 'none';
  return (
    <VStack gap={2} as="fieldset" id={`${prefix}-tools`} className="tool-permissions" aria-label="Tools" aria-invalid={Boolean(error)}>
      <legend>Tools</legend>
      <HStack gap={2} vAlign="center" wrap="wrap">
        <Text type="supporting">Inspect files</Text>
        <HStack gap={3} wrap="wrap">{TOOLS.filter(t => t !== 'bash').map(box)}</HStack>
      </HStack>
      <HStack gap={2} vAlign="center" wrap="wrap">
        <Text type="supporting">Run commands</Text>{box('bash')}
      </HStack>
      <Text type="supporting">Shell commands can change files. Disable the shell for inspection only.</Text>
      {original && original.join() !== value.join() && (
        <output className="tool-diff" aria-live="polite">{summary(original)} → {summary(value)}</output>
      )}
    </VStack>
  );
}

function AgentModel({ prefix, form, set }) {
  return (
    <HStack gap={2} wrap="wrap" className="agent-fields">
      <Selector id={prefix + '-model'} label="Model" options={toSelector(form.modelOptions)} value={form.fields.model || AUTO}
        isDisabled={form.disabled || form.modelPinned} onChange={(v) => set('model', fromSelector(v))}
        status={invalid(form.invalid === 'model', form.error)} description={form.modelNote || undefined} />
      <Selector id={prefix + '-thinking'} label="Thinking" options={toSelector(form.thinkingOptions)} value={form.fields.thinking || AUTO}
        isDisabled={form.disabled || form.thinkingPinned} onChange={(v) => set('thinking', fromSelector(v))}
        status={invalid(form.invalid === 'thinking', form.error)} description={form.thinkingNote || undefined} />
    </HStack>
  );
}

function Instruction({ prefix, form, set, onReset }) {
  const id = prefix + '-instruction';
  return (
    <VStack gap={1} id={id + '-row'}>
      <TextArea id={id} label="Handoff instruction" description="What should this gate check?" value={form.fields.instruction}
        onChange={(v) => set('instruction', v)} rows={4} htmlMaxLength={INSTRUCTION_MAX} isDisabled={form.disabled}
        status={invalid(form.invalid === 'instruction', form.error)} aria-describedby={id + '-count'} />
      <HStack gap={2} hAlign="end" vAlign="center" wrap="wrap">
        <Dictation target={id} owner={form.for} />
        {form.resetInstruction && <Button id="settings-instruction-reset" size="sm" variant="ghost" label="Reset to default" onClick={onReset} />}
        <Text type="code" id={id + '-count'} data-tone={form.count.tone || undefined}>{form.count.text}</Text>
      </HStack>
    </VStack>
  );
}

function SettingsForm({ s, store }) {
  const f = s.fields;
  const text = (id, name, label, extra = {}) => (
    <TextInput id={id} label={label} value={f[name]} onChange={(v) => store.setSettings(name, v)} isDisabled={s.disabled} autoComplete="off"
      status={invalid(s.invalid === name, s.error)} maxLength={name === 'name' ? NAME_MAX : name === 'title' ? TITLE_MAX : undefined} {...extra} />
  );
  return (
    <form id="settings-panel" noValidate aria-labelledby="settings-title" onSubmit={(ev) => { ev.preventDefault(); store.saveSettings(); }}
      onKeyDown={escapeTo(store.closeSettings)}>
      <VStack gap={3}>
        <h4 id="settings-title">{s.title}</h4>
        {s.identity && (
          <VStack gap={2} id="settings-identity">
            <HStack gap={2} wrap="wrap" className="agent-fields">{text('settings-name', 'name', 'Name')}{text('settings-role-title', 'title', 'Title')}</HStack>
            <HStack gap={2} wrap="wrap" className="agent-fields">
              {text('settings-pass', 'passKeyword', 'Pass keyword', { autoCapitalize: 'characters', spellCheck: false })}
              {text('settings-fail', 'failKeyword', 'Fail keyword', { autoCapitalize: 'characters', spellCheck: false })}
            </HStack>
          </VStack>
        )}
        <AgentModel prefix="settings" form={s} set={store.setSettings} />
        {s.gate && <Instruction prefix="settings" form={s} set={store.setSettings} onReset={store.resetInstruction} />}
        {s.toolsLocked ? (
          <VStack gap={1}>
            <strong>Tools</strong>
            <Text type="code">{s.tools.join(' · ') || 'None'}</Text>
            <Text type="supporting">{s.toolsNote}</Text>
          </VStack>
        ) : (
          <Tools prefix="settings" value={f.tools} original={s.originalTools} disabled={s.disabled} set={store.setSettings}
            shell={s.tools.includes('powershell') ? 'powershell' : 'bash'} error={s.invalid === 'tools' && s.error} />
        )}
        {s.delete && <Button id="settings-delete" size="sm" variant="destructive" label="Delete agent" isDisabled={s.delete.disabled} onClick={store.deleteAgent} />}
      </VStack>
    </form>
  );
}

function CreateForm({ c, store }) {
  const f = c.fields;
  const text = (id, name, label, extra = {}) => (
    <TextInput id={id} label={label} value={f[name]} onChange={(v) => store.setCreate(name, v)} isDisabled={c.disabled} autoComplete="off"
      status={invalid(c.invalid === name, c.error)} maxLength={name === 'name' ? NAME_MAX : name === 'title' ? TITLE_MAX : undefined} {...extra} />
  );
  return (
    <form id="create-panel" noValidate aria-labelledby="create-title" onSubmit={(ev) => { ev.preventDefault(); store.submitCreate(); }}
      onKeyDown={escapeTo(store.closeCreate)}>
      <VStack gap={3}>
        <h4 id="create-title">New gate agent</h4>
        <Text type="supporting" display="block">A gate checks the Developer’s work. Include it by choosing Workflow when you start a Team run.</Text>
        <HStack gap={2} wrap="wrap" className="agent-fields">
          {text('create-id', 'id', 'ID', {
            description: c.idInvalid ? undefined : c.idHint.text, status: invalid(c.idInvalid, c.invalid === 'id' ? c.error : c.idHint.text), autoCapitalize: 'off', spellCheck: false,
            'aria-describedby': 'create-id-hint',
          })}
          {text('create-name', 'name', 'Name')}
        </HStack>
        <Text id="create-id-hint" hidden data-tone={c.idHint.tone || undefined}>{c.idHint.text}</Text>
        {text('create-role-title', 'title', 'Title', { description: 'what it checks, for example Lint' })}
        <HStack gap={2} wrap="wrap" className="agent-fields">
          {text('create-pass', 'passKeyword', 'Pass keyword', { isOptional: true, placeholder: c.placeholders.pass, autoCapitalize: 'characters', spellCheck: false })}
          {text('create-fail', 'failKeyword', 'Fail keyword', { isOptional: true, placeholder: c.placeholders.fail, autoCapitalize: 'characters', spellCheck: false })}
        </HStack>
        <AgentModel prefix="create" form={c} set={store.setCreate} />
        <Instruction prefix="create" form={c} set={store.setCreate} />
        <Tools prefix="create" value={f.tools} disabled={c.disabled} error={c.invalid === 'tools' && c.error} set={store.setCreate} />
      </VStack>
    </form>
  );
}

function AgentFooter({ s, store }) {
  const panel = s.editor ?? s.settings ?? s.create;
  const prefix = s.editor ? 'prompt' : s.settings ? 'settings' : 'create';
  const close = s.editor ? store.closeEditor : s.settings ? store.closeSettings : s.create ? store.closeCreate : store.requestClose;
  const failure = s.conflict ? 'Settings changed elsewhere. Copy any draft you need before reloading.' : s.error || panel?.error;
  const saveLabel = s.create ? 'Create agent' : s.settings ? 'Save settings' : 'Save prompt';
  return (
    <VStack gap={2} className="sheet-status" onKeyDown={panel ? escapeTo(close) : undefined}>
      {failure && <Text id={s.error || s.conflict ? 'agents-error' : prefix + '-error'} role="alert" display="block">{failure}</Text>}
      <HStack gap={2} vAlign="center" hAlign="between" wrap="wrap">
        <VStack gap={0} className="sheet-status-copy">
          <Text type="supporting" id="agents-foot">{s.foot}</Text>
          <Text type="supporting" id="agents-status" role="status" tabIndex={-1}>{!panel && s.status}</Text>
          {panel && <StatusLine id={prefix + '-status'} text={panel.status.text} tone={panel.status.tone} />}
        </VStack>
        <HStack gap={2} vAlign="center" hAlign="end" wrap="wrap">
          {(s.conflict || s.error || s.modelsUnavailable) &&
            <Button id="agents-reload" size="sm" label="Reload" isDisabled={s.busy || s.loading} onClick={store.reload} />}
          {s.editor?.reset && <Button id="prompt-reset" size="sm" label={s.editor.reset.label}
            isDisabled={s.editor.reset.disabled} onClick={store.resetPrompt} />}
          {panel ? (
            <Button id={prefix + '-cancel'} size="sm" label={s.editor?.cancel.label ?? 'Cancel'} isDisabled={s.busy} onClick={close} />
          ) : <Button size="sm" label="Close" data-close onClick={store.requestClose} />}
          {(s.create || panel?.save) && <Button id={s.create ? 'create-submit' : prefix + '-save'} size="sm" type="submit"
            form={prefix + '-panel'} variant="primary" label={saveLabel} isDisabled={s.busy || s.conflict || panel.save?.disabled} />}
        </HStack>
      </HStack>
    </VStack>
  );
}

export function AgentsDrawer({ store }) {
  const s = useStore(store);
  const [query, setQuery] = useState('');
  useEffect(() => {
    if (!s.open) setQuery('');
    if (!s.open || !s.focus.to) return;
    const frame = requestAnimationFrame(() => {
      if (s.focus.to.startsWith('row:') && document.activeElement === byId('agent-filter')) return;
      focusField(focusTarget(s.focus.to), byId('agents-status'));
    });
    return () => cancelAnimationFrame(frame);
  }, [s.open, s.focus.seq]);
  const filter = query.trim().toLowerCase();
  const rows = (s.rows ?? []).filter(r => r.edit.open || r.settings.open || !filter ||
    [r.name, r.title, r.kind, r.description, r.id, r.tools, r.model, r.source.text, ...r.keywords, r.shell ? 'shell' : '']
      .some(v => v.toLowerCase().includes(filter)));
  return (
    <DrawerShell id="agents-dialog" open={s.open} onClose={store.requestClose} label="Agents" purpose="form"
      icon="M10 5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0ZM2 14a5.5 5.5 0 0 1 11 0M12 3a2.5 2.5 0 0 1 0 4.5M13 9q2 1 2 4"
      footer={<AgentFooter s={s} store={store} />}>
      {s.createRow && (
        <HStack gap={2} wrap="wrap" vAlign="center" id="create-row" className="sheet-list-bar">
          <FilterField id="agent-filter" label="Filter agents" placeholder="Find an agent, tool or model" value={query} onChange={setQuery} />
          <Button id="create-open" size="sm" label="New agent" aria-controls={s.create ? 'create-panel' : undefined}
            aria-expanded={s.createRow.open} isDisabled={s.createRow.disabled} onClick={() => { setQuery(''); store.toggleCreate(); }} />
        </HStack>
      )}
      <Text type="supporting" display="block">Changes apply to new runs across all projects.</Text>
      {s.createRow?.limit && <Text type="supporting" id="create-limit">{s.createRow.limit}</Text>}
      {s.modelsUnavailable && <Text type="supporting" data-tone="warn">Model list unavailable. Your current selections are preserved.</Text>}
      {s.warnings.length > 0 && (
        <VStack gap={1} as="ul" id="agents-warnings" aria-label="Skipped agent settings">
          {s.warnings.map((w, i) => <Text key={i} as="li" type="supporting" display="block">{w}</Text>)}
        </VStack>
      )}
      {s.create && <CreateForm c={s.create} store={store} />}
      {s.empty && <Text type="supporting" display="block" id="agents-empty">{s.empty}</Text>}
      {s.rows && (
        <VStack gap={0} as="ul" id="agents-list" className="sheet-list" aria-label="Agent roles">
          {rows.map(r => (
            <AgentRow r={r} store={store} key={r.id}>
              {s.editor?.for === r.id && <PromptEditor p={s.editor} store={store} />}
              {s.settings?.for === r.id && <SettingsForm s={s.settings} store={store} />}
            </AgentRow>
          ))}
        </VStack>
      )}
      {filter && rows.length === 0 && <Text role="status" type="supporting">No matching agents. Try another name, tool or model.</Text>}
    </DrawerShell>
  );
}

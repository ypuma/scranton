// The Agents drawer as its tests read it: every element they knew by id, answered from agents-store.js. What the
// island draws from that store has its own tests (agents-island.test.js); these drive the logic.
const FIELD = {
  'settings-name': 'name', 'settings-role-title': 'title', 'settings-pass': 'passKeyword', 'settings-fail': 'failKeyword',
  'settings-instruction': 'instruction', 'settings-model': 'model', 'settings-thinking': 'thinking',
  'create-id': 'id', 'create-name': 'name', 'create-role-title': 'title', 'create-pass': 'passKeyword', 'create-fail': 'failKeyword',
  'create-instruction': 'instruction', 'create-model': 'model', 'create-thinking': 'thinking',
};
const TOOLS = ['read', 'grep', 'find', 'ls', 'bash'];
// the store's focus requests as the element ids of the drawer
const FOCUS_IDS = {
  'settings-title': 'settings-role-title', 'settings-passKeyword': 'settings-pass', 'settings-failKeyword': 'settings-fail', 'settings-tools': 'settings-tool-read',
  'create-title': 'create-role-title', 'create-passKeyword': 'create-pass', 'create-failKeyword': 'create-fail', 'create-tools': 'create-tool-read',
};

// defaults, then fields with their getters and setters kept live (a spread would read each getter once)
function node(fields) {
  const base = {
    hidden: false, textContent: '', disabled: false, dataset: {}, childNodes: [], attrs: {},
    getAttribute(k) { return this.attrs[k] ?? null; },
    async fire() {},
    click() { return this.fire('click'); },
  };
  return Object.defineProperties(base, Object.getOwnPropertyDescriptors(fields));
}

export function agentsProbe(store) {
  const s = () => store.snapshot();
  const close = node({ id: 'close', fire: async () => store.requestClose() });

  function field(id) {
    const form = id.startsWith('settings') ? 'settings' : 'create';
    const name = FIELD[id];
    const view = () => s()[form];
    const set = form === 'settings' ? store.setSettings : store.setCreate;
    const options = () => {
      const list = name === 'model' ? view()?.modelOptions : name === 'thinking' ? view()?.thinkingOptions : null;
      return (list ?? []).flatMap((o) => (o.type === 'section' ? o.options : [o])).map((o) => ({ value: o.value, textContent: o.label }));
    };
    return node({
      id,
      get value() { return view()?.fields[name] ?? ''; },
      set value(v) { set(name, v); },
      get hidden() { return !view(); },
      get disabled() {
        const v = view();
        if (!v) return true;
        if (name === 'model' && v.modelPinned) return true;
        if (name === 'thinking' && v.thinkingPinned) return true;
        return v.disabled;
      },
      get placeholder() { return name === 'passKeyword' ? view()?.placeholders?.pass : name === 'failKeyword' ? view()?.placeholders?.fail : ''; },
      get childNodes() { return options(); },
      getAttribute(k) {
        if (k !== 'aria-invalid') return null;
        const v = view();
        if (form === 'create' && name === 'id') return v?.idInvalid ? 'true' : null;
        return v?.invalid === name ? 'true' : null;
      },
    });
  }

  function tool(id) {
    const form = id.startsWith('settings') ? 'settings' : 'create';
    const t = id.split('-').at(-1);
    const set = form === 'settings' ? store.setSettings : store.setCreate;
    return node({
      id,
      get checked() { return Boolean(s()[form]?.fields.tools.includes(t)); },
      set checked(on) {
        const cur = s()[form].fields.tools;
        set('tools', on ? TOOLS.filter((x) => x === t || cur.includes(x)) : cur.filter((x) => x !== t));
      },
      get disabled() { return !s()[form] || s()[form].disabled; },
    });
  }

  const els = {
    'agents-open': () => node({ get hidden() { return !s().button.shown; }, fire: async () => store.open() }),
    'agents-dialog': () => node({
      get open() { return s().open; },
      querySelectorAll: () => [close],
      // Escape: the dialog would close by itself; unsaved edits ask first
      async fire(type, ev = {}) {
        if (type !== 'cancel') return;
        if (s().foot) ev.preventDefault?.();
        store.requestClose();
      },
    }),
    'agents-status': () => node({ get textContent() { return s().status; } }),
    'agents-foot': () => node({ get textContent() { return s().foot; } }),
    'agents-error': () => node({ get textContent() { return s().error; }, get hidden() { return !s().error; } }),
    'agents-empty': () => node({ get textContent() { return s().empty; }, get hidden() { return !s().empty; } }),
    'agents-warnings': () => node({ get hidden() { return !s().warnings.length; }, get childNodes() { return s().warnings.map((w) => node({ textContent: w })); } }),
    'agents-list': () => node({ get hidden() { return !s().rows; }, get childNodes() { return s().rows ?? []; } }),
    // prompt editor
    'prompt-panel': () => node({
      get hidden() { return !s().editor; },
      async fire(type, ev = {}) {
        if (type === 'submit') return store.savePrompt();
        if (type === 'keydown') return keys(ev, store.closeEditor, store.savePrompt);
      },
    }),
    'prompt-text': () => node({
      get value() { return s().editor?.text ?? ''; },
      set value(v) { store.setPrompt(v); },
      get readOnly() { return Boolean(s().editor?.readOnly); },
      get disabled() { return Boolean(s().editor?.disabled); },
      getAttribute(k) { return k === 'aria-invalid' && s().editor?.invalid ? 'true' : null; },
      async fire(type, ev = {}) { if (type === 'keydown') return keys(ev, store.closeEditor, store.savePrompt); },
    }),
    'prompt-title': () => node({ get textContent() { return s().editor?.title ?? ''; } }),
    'prompt-count': () => node({ get textContent() { return s().editor?.count.text ?? ''; }, get dataset() { return { tone: s().editor?.count.tone ?? '' }; } }),
    'prompt-note': () => node({ get textContent() { return s().editor?.note ?? ''; }, get hidden() { return !s().editor?.note; } }),
    'prompt-warning': () => node({ get textContent() { return s().editor?.warning ?? ''; }, get hidden() { return !s().editor?.warning; } }),
    'prompt-error': () => node({ get textContent() { return s().editor?.error ?? ''; }, get hidden() { return !s().editor?.error; } }),
    'prompt-status': () => node({ get textContent() { return s().editor?.status.text ?? ''; }, get dataset() { return { tone: s().editor?.status.tone ?? '' }; } }),
    'prompt-save': () => node({ get hidden() { return !s().editor?.save; }, get disabled() { return s().editor?.save?.disabled ?? true; }, fire: async () => store.savePrompt() }),
    'prompt-reset': () => node({ get hidden() { return !s().editor?.reset; }, get textContent() { return s().editor?.reset?.label ?? ''; }, fire: async () => store.resetPrompt() }),
    'prompt-cancel': () => node({ get textContent() { return s().editor?.cancel.label ?? ''; }, fire: async () => store.closeEditor() }),
    // settings
    'settings-panel': () => node({
      get hidden() { return !s().settings; },
      async fire(type, ev = {}) {
        if (type === 'submit') return store.saveSettings();
        if (type === 'keydown' && ev.key === 'Escape') {
          ev.preventDefault?.();
          ev.stopPropagation?.();
          return store.closeSettings();
        }
      },
    }),
    'settings-title': () => node({ get textContent() { return s().settings?.title ?? ''; } }),
    'settings-identity': () => node({ get hidden() { return !s().settings?.identity; } }),
    'settings-model-note': () => node({ get textContent() { return s().settings?.modelNote ?? ''; }, get hidden() { return !s().settings?.modelNote; } }),
    'settings-thinking-note': () => node({ get textContent() { return s().settings?.thinkingNote ?? ''; }, get hidden() { return !s().settings?.thinkingNote; } }),
    'settings-instruction-row': () => node({ get hidden() { return !s().settings?.gate; } }),
    'settings-instruction-reset': () => node({ get hidden() { return !s().settings?.resetInstruction; }, fire: async () => store.resetInstruction() }),
    'settings-instruction-count': () => node({ get textContent() { return s().settings?.count.text ?? ''; }, get dataset() { return { tone: s().settings?.count.tone ?? '' }; } }),
    'settings-error': () => node({ get textContent() { return s().settings?.error ?? ''; }, get hidden() { return !s().settings?.error; } }),
    'settings-status': () => node({ get textContent() { return s().settings?.status.text ?? ''; } }),
    'settings-delete': () => node({ get hidden() { return !s().settings?.delete; }, get disabled() { return s().settings?.delete?.disabled ?? true; }, fire: async () => store.deleteAgent() }),
    'settings-cancel': () => node({ fire: async () => store.closeSettings() }),
    'settings-save': () => node({ get disabled() { return s().settings?.save.disabled ?? true; }, fire: async () => store.saveSettings() }),
    // new agent
    'create-row': () => node({ get hidden() { return !s().createRow; } }),
    'create-open': () => node({
      get disabled() { return s().createRow?.disabled ?? true; },
      getAttribute(k) { return k === 'aria-expanded' ? String(Boolean(s().createRow?.open)) : null; },
      fire: async () => store.toggleCreate(),
    }),
    'create-limit': () => node({ get textContent() { return s().createRow?.limit ?? ''; }, get hidden() { return !s().createRow?.limit; } }),
    'create-panel': () => node({
      get hidden() { return !s().create; },
      async fire(type, ev = {}) {
        if (type === 'submit') return store.submitCreate();
        if (type === 'keydown' && ev.key === 'Escape') {
          ev.preventDefault?.();
          ev.stopPropagation?.();
          return store.closeCreate();
        }
      },
    }),
    'create-id-hint': () => node({ get textContent() { return s().create?.idHint.text ?? ''; }, get dataset() { return { tone: s().create?.idHint.tone ?? '' }; } }),
    'create-instruction-count': () => node({ get textContent() { return s().create?.count.text ?? ''; }, get dataset() { return { tone: s().create?.count.tone ?? '' }; } }),
    'create-error': () => node({ get textContent() { return s().create?.error ?? ''; }, get hidden() { return !s().create?.error; } }),
    'create-status': () => node({ get textContent() { return s().create?.status.text ?? ''; } }),
    'create-cancel': () => node({ fire: async () => store.closeCreate() }),
    'create-submit': () => node({ get disabled() { return s().create?.disabled ?? true; }, fire: async () => store.submitCreate() }),
  };

  async function keys(ev, closeForm, save) {
    if (ev.key === 'Escape') {
      ev.preventDefault?.();
      ev.stopPropagation?.();
      return closeForm();
    }
    if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
      ev.preventDefault?.();
      return save();
    }
  }

  const cache = new Map();
  function $(id) {
    if (!cache.has(id)) {
      const made = FIELD[id] ? field(id) : /-tool-/.test(id) ? tool(id) : els[id]?.();
      if (!made) throw new Error(`agentsProbe: no element ${id}`);
      made.id = id;
      cache.set(id, made);
    }
    return cache.get(id);
  }

  // the rows as the tests knew their parts; each button names the focus request that means it
  function row(i) {
    const r = s().rows[i];
    const text = (t) => node({ textContent: t });
    return {
      id: r.id,
      name: text(r.name), title: text(r.title), kind: text(r.kind),
      source: node({ textContent: r.source.text, dataset: { tone: r.source.tone } }),
      about: text(`${r.description ? `${r.description} ` : ''}id ${r.id}`),
      keywords: node({ childNodes: r.keywords.map(text), attrs: { 'aria-label': `Keywords ${r.keywords.join(', ')}` } }),
      tools: node({ textContent: r.tools, attrs: { title: r.tools ? `Tools: ${r.tools}` : '' } }),
      model: node({ textContent: r.model, attrs: { title: `Model: ${r.model}` } }),
      edit: node({
        id: `row:${r.id}:edit`, textContent: r.edit.label, disabled: r.edit.disabled,
        attrs: { 'aria-label': r.edit.aria, 'aria-expanded': String(r.edit.open) }, fire: async () => store.toggleEditor(r.id),
      }),
      settings: node({
        id: `row:${r.id}:settings`, textContent: 'Settings', disabled: r.settings.disabled,
        attrs: { 'aria-label': r.settings.aria, 'aria-expanded': String(r.settings.open) }, fire: async () => store.toggleSettings(r.id),
      }),
    };
  }

  // whether the store last asked for focus on this element (the island moves it there)
  function isFocused(el) {
    let to = s().focus.to;
    if (to?.endsWith(':settings-or-status')) to = to.replace(/-or-status$/, '');
    return (FOCUS_IDS[to] ?? to) === el.id;
  }

  return { $, row, rows: () => s().rows ?? [], close, isFocused };
}

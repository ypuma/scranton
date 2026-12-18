// Serialized into the isolated realm. No imports, host objects or callable host references.
export function catalogApi(catalog, call) {
  const { tools: entries, namespaces, errors } = catalog;
  const normalize = value => String(value).toLowerCase().replace(/[^a-z0-9]/g, '');
  const serverKey = name => String(name).replace(/^mcp__/i, '').toLowerCase().replace(/[^a-z0-9_]/g, '_');
  const byServer = name => entries.filter(t => serverKey(t.server) === serverKey(name));
  const descriptions = new Map(namespaces.map(n => [n.name, n.description ?? '']));
  const select = name => {
    const exact = entries.find(t => t.name === name);
    if (exact) return exact;
    const matches = entries.filter(t => [t.name, t.server + '.' + t.tool, t.tool].some(n => normalize(n) === normalize(name)));
    return matches.length === 1 ? matches[0] : undefined;
  };
  const brief = ({ name, description }) => ({ name, description });
  function type(schema, depth = 0) {
    if (!schema || depth > 4) return 'unknown';
    if (schema.enum) return schema.enum.slice(0, 16).map(v => JSON.stringify(v)).join(' | ');
    if (Array.isArray(schema.type)) return schema.type.map(t => type({ ...schema, type: t }, depth + 1)).join(' | ');
    if (schema.oneOf || schema.anyOf) return (schema.oneOf ?? schema.anyOf).map(child => type(child, depth + 1)).join(' | ');
    if (schema.type === 'array') return 'Array<' + type(schema.items, depth + 1) + '>';
    if (schema.type === 'integer') return 'number';
    if (schema.type !== 'object' && !schema.properties) return schema.type || 'unknown';
    const fields = Object.entries(schema.properties ?? {}).slice(0, 100).map(([key, child]) => {
      const field = /^[a-zA-Z_$][\w$]*$/.test(key) ? key : JSON.stringify(key);
      const note = typeof child?.description === 'string' ? ' /* ' + child.description.slice(0, 120) + ' */' : '';
      return field + (schema.required?.includes(key) ? '' : '?') + ': ' + type(child, depth + 1) + note;
    });
    return '{ ' + fields.join('; ') + ' }';
  }
  function declaration(t) {
    const output = t.outputSchema ? ' & { structuredContent?: ' + type(t.outputSchema) + ' }' : '';
    return 'tools.' + t.name + '(args: ' + type(t.inputSchema) + '): Promise<CallToolResult' + output + '>';
  }
  function describeTool(name) {
    const t = select(name);
    return t && { ...brief(t), declaration: declaration(t), inputSchema: t.inputSchema, outputSchema: t.outputSchema };
  }
  function describeNamespace(name) {
    const ns = namespaces.find(n => serverKey(n.name) === serverKey(name));
    return ns && { ...ns, tools: byServer(name).map(brief) };
  }
  // BM25 over the selected namespace. Weight tool names more than prose.
  const words = s => String(s).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().match(/[\p{L}\d]+/gu) ?? [];
  function searchTools(query, { limit = 8, namespace } = {}) {
    const terms = new Set(words(query ?? '').slice(0, 16));
    const candidates = namespace ? byServer(namespace) : entries;
    const take = Math.min(100, Math.max(0, limit));
    if (!terms.size) return candidates.slice(0, take).map(brief);
    const frequency = new Map();
    const ranked = candidates.map(tool => {
      const counts = new Map();
      const tokens = words([tool.tool, tool.tool, tool.server, descriptions.get(tool.server), tool.description].join(' '));
      for (const word of tokens) if (terms.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
      for (const word of counts.keys()) frequency.set(word, (frequency.get(word) ?? 0) + 1);
      return { tool, length: tokens.length, counts, score: 0 };
    });
    const average = ranked.reduce((sum, doc) => sum + doc.length, 0) / ranked.length || 1;
    for (const doc of ranked) {
      const norm = 1.2 * (0.25 + 0.75 * doc.length / average);
      for (const [word, count] of doc.counts) {
        const idf = Math.log((ranked.length + 1) / (frequency.get(word) + 0.5));
        doc.score += idf * count * 2.2 / (count + norm);
      }
    }
    return ranked.filter(item => item.score).sort((a, b) => b.score - a.score)
      .slice(0, take).map(item => brief(item.tool));
  }
  const show = t => [t.description, declaration(t)].filter(Boolean).join('\n');
  function api(...args) {
    if (!args.length) return [...namespaces.map(n => n.name + ' (' + byServer(n.name).length + ') ' + n.description), ...errors].join('\n');
    return args.map(arg => {
      if (!arg || typeof arg !== 'string' && typeof arg !== 'object') throw new Error('Expected a tool name, server or search options');
      if (typeof arg === 'string' || arg.namespace && !arg.query) {
        const name = typeof arg === 'string' ? arg : arg.namespace;
        const ns = describeNamespace(name);
        if (ns) {
          const list = byServer(name).map(show).join('\n');
          return [ns.description, ns.instructions, list.length <= 6000 ? list : ns.tools.map(t => t.name).join('\n')].filter(Boolean).join('\n');
        }
        const t = select(name);
        if (t) return show(t);
      }
      const { query, namespace, limit = 6 } = typeof arg === 'string' ? { query: arg } : arg;
      return searchTools(query, { namespace, limit }).map(({ name }) => show(select(name))).join('\n') || 'No matching MCP tools';
    }).join('\n\n');
  }
  const methods = Object.create(null);
  for (const { name } of entries) methods[name] = (args = {}) => call(name, args);
  const tools = new Proxy(Object.freeze(methods), { get(target, key) {
    if (typeof key !== 'string' || !/^mcp__/i.test(key)) return undefined;
    return target[key] ?? target[select(key)?.name];
  } });
  return { api, tools, ALL_TOOLS: entries.map(brief), searchTools, describeTool, describeNamespace };
}

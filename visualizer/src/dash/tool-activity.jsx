import { useMemo, useState } from 'react';
import { HStack } from '@astryxdesign/core/HStack';
import { selectCalls } from '/js/tool-activity.js';
import { plural } from '/js/format.js';
import { CopyButton } from '../shared/text.jsx';
import { FilterField } from '../shared/filter-field.jsx';

const PAGE = 24;
const outcomes = [
  { id: 'all', label: 'All' }, { id: 'issues', label: 'Issues' }, { id: 'partial', label: 'Partial' },
];

export function ToolActivity({ data }) {
  const [name, setName] = useState('');
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [shown, setShown] = useState(PAGE);
  const rows = useMemo(() => selectCalls(data.rows, { name, filter, search }), [data.rows, name, filter, search]);
  const reset = () => { setName(''); setFilter('all'); setSearch(''); setShown(PAGE); };
  if (!data.rows.length) return <p className="hint">No tools requested yet.</p>;
  const brief = () => rows.map(r => [r.ts, r.source, r.name, r.detail, r.label].filter(Boolean).join(' · ')).join('\n');
  return (
    <section className="tool-activity" aria-label="Tool requests">
      <ul className="tool-groups" aria-label="Filter by tool">
        {data.groups.map(g => <li key={g.name}>
          <button type="button" aria-pressed={name === g.name} onClick={() => { setName(name === g.name ? '' : g.name); setShown(PAGE); }}
            title={plural(g.count, 'call') + (g.timed ? ' · ' + g.durationMs + ' ms across ' + plural(g.timed, 'timed call') : '')}>
            <strong>{g.name}</strong> {g.count}{g.issues > 0 && <small>{plural(g.issues, 'issue')}</small>}
          </button>
        </li>)}
      </ul>
      <FilterField label="Filter tools" placeholder="Tool, file, command or agent" id="tools-filter" value={search}
        onChange={value => { setSearch(value); setShown(PAGE); }} />
      <HStack className="tools-toolbar" gap={1} wrap="wrap" vAlign="center">
        {outcomes.map(f => <button type="button" key={f.id} aria-pressed={filter === f.id}
          onClick={() => { setFilter(f.id); setShown(PAGE); }}>{f.label} {f.id === 'all' ? data.rows.length : data[f.id]}</button>)}
        {(search || name || filter !== 'all') && <button type="button" onClick={reset}>Reset</button>}
        {rows.length > 0 && <CopyButton text={brief} what="matching tool calls" label="Copy" />}
      </HStack>
      {(data.clipped || data.legacy > 0) && <p className="hint">
        {data.clipped && 'Showing calls in recent activity. '}
        {data.legacy > 0 && (data.legacy === data.rows.length
          ? 'This run recorded requests only.' : plural(data.legacy, 'call') + ' without a recorded result.')}
      </p>}
      <p className="sr-only" role="status">{plural(rows.length, 'matching call')}</p>
      {rows.length ? <ol className="tool-rows" aria-label="Calls, newest first">
        {rows.slice(0, shown).map(r => <li key={r.seq} data-outcome={r.state} data-issue={r.issue || undefined}>
          <details>
            <summary>
              <strong>{r.name}</strong>
              <code title={r.detail}>{r.detail || r.source}</code>
              {r.state !== 'legacy' && <small>{r.label}</small>}
            </summary>
            <p>{r.detail}</p>
            <footer>
              <time title={r.ts ?? ''}>{r.when}</time>
              <b title={r.lane}>{r.source}</b>
              <small>#{r.seq}</small>
              {r.detail && <CopyButton text={r.detail} what="displayed tool request" />}
            </footer>
          </details>
        </li>)}
      </ol> : <p className="hint">No matching calls.</p>}
      {shown < rows.length && <button type="button" className="btn btn-small" onClick={() => setShown(shown + PAGE)}>
        Show {Math.min(rows.length - shown, PAGE)} older calls
      </button>}
    </section>
  );
}

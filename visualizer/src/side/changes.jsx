import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { IconButton } from '@astryxdesign/core/IconButton';
import { actionLabel, previewLines } from '/js/diff.js';
import { revealBidi } from '/js/pipeline-model.js';
import { DIFF_PAGE } from '/js/side-panel.js';
import { FilterField } from '../shared/filter-field.jsx';
import { Glyph, readPrefs, savePrefs } from '../shared/module-layout.jsx';
import { CopyButton, PathText } from '../shared/text.jsx';

const FILES = 72;
const fileIcon = 'M3 1.5h6.5l3.5 3.6v9.4H3z M9 2v3.5h3.5';
const match = (path, who, query) => !query || (path + ' ' + (who ?? '')).toLowerCase().includes(query);

function Delta({ file }) {
  if (file.binary) return <small>Binary</small>;
  if (!file.added && !file.removed) return <small>{actionLabel(file.action)}</small>;
  return <small className="change-delta"><ins>+{file.added}</ins> <del>−{file.removed}</del></small>;
}

function Files({ files, active, select, reported, integrated, agents }) {
  const [cap, setCap] = useState(FILES);
  const items = useRef(null);
  const move = event => {
    const buttons = [...items.current.querySelectorAll('button[data-file]')];
    const i = buttons.indexOf(event.target);
    if (i < 0) return;
    const dest = { ArrowUp: i - 1, ArrowDown: i + 1, Home: 0, End: buttons.length - 1 };
    if (!Object.hasOwn(dest, event.key)) return;
    event.preventDefault();
    const next = buttons[dest[event.key]];
    if (next) { next.focus(); next.click(); }
  };
  return (
    <section className="change-list" aria-label="File list">
      <ul className="changes-files" id="changes-files" aria-label="Files in the patch" hidden={!files.length}
        ref={items} onKeyDown={move}>
        {files.slice(0, cap).map(file => {
          const who = agents.get(file.path);
          return <li key={file.path}>
            <button type="button" data-file="" aria-pressed={file === active} aria-controls="changes-diff"
              title={[actionLabel(file.action), who?.by].filter(Boolean).join(' · ')} onClick={() => select(file)}>
              <Glyph path={fileIcon} />
              <PathText path={revealBidi(file.path)} className="changes-path mono" />
              <Delta file={file} />
            </button>
          </li>;
        })}
      </ul>
      {files.length > cap && <Button variant="ghost" size="sm" label={'More files (' + (files.length - cap) + ')'} onClick={() => setCap(cap + FILES)} />}
      {[[integrated, 'Integrated files'], [reported, 'Reported by agents']].map(([group, title]) =>
        !!group.length && <section className="reported-files" key={title}>
        <h3 className="pv-h">{title}</h3>
        <ul>{group.slice(0, cap).map(f => <li key={f.path}>
          <PathText path={revealBidi(f.path)} className="changes-path mono" />
          <small>{[f.kind === 'wrote' ? 'written' : f.kind, f.by].filter(Boolean).join(' · ')}</small>
        </li>)}</ul>
        {group.length > cap && <Button variant="ghost" size="sm" label="Show more reports" onClick={() => setCap(cap + FILES)} />}
      </section>)}
    </section>
  );
}

function Patch({ patch, file, who, partial }) {
  const [page, setPage] = useState(0);
  const code = useRef(null);
  const length = file.end - file.start;
  const pages = Math.ceil(length / DIFF_PAGE);
  const current = Math.min(page, pages - 1);
  const offset = current * DIFF_PAGE;
  const lines = useMemo(() => previewLines(patch, file, offset, DIFF_PAGE), [patch, file, offset]);
  useLayoutEffect(() => { code.current.scrollTop = 0; code.current.scrollLeft = 0; }, [current]);
  const change = step => setPage(current + step);
  const title = file.unnamed ? 'Diff' : revealBidi(file.path);
  const copy = () => patch.text.slice(file.from, file.to);
  const part = partial && file.end === patch.count;
  return (
    <section className="change-preview" aria-label="Selected patch">
      <HStack className="change-where" gap={1} vAlign="center">
        <strong title={title}>{title}</strong>
        {!file.unnamed && <CopyButton text={file.path} what="file path" />}
        <small>{[actionLabel(file.action), who?.by].filter(Boolean).join(' · ')}</small>
      </HStack>
      <header className="out-head">
        <h3 className="out-title">Diff</h3>
        <small className="section-aside">{length + (length === 1 ? ' line' : ' lines')}</small>
        <CopyButton text={copy} what={part ? 'partial diff' : 'the diff'} label={part ? 'Copy partial' : 'Copy'} />
      </header>
      <pre className="pv-diff changes-diff" id="changes-diff" ref={code} tabIndex={0} aria-label={'Diff of ' + title}
        onKeyDown={event => {
          const step = event.key === 'PageDown' ? 1 : event.key === 'PageUp' ? -1 : 0;
          if (!event.altKey || !step || current + step < 0 || current + step >= pages) return;
          event.preventDefault();
          change(step);
        }}>
        {lines.map(({ text, kind, before, after }, i) => <code key={offset + i} className="dl" data-kind={kind}
          data-line={after ?? before ?? undefined}>{revealBidi(text) || ' '}</code>)}
      </pre>
      {pages > 1 && <nav className="change-pages" aria-label="Patch pages">
        <IconButton size="sm" variant="ghost" label="Previous lines" isDisabled={current === 0}
          icon={<Glyph path="M10 4 6 8l4 4" />} onClick={() => change(-1)} />
        <small role="status">{offset + 1}–{offset + lines.length} of {length}</small>
        <IconButton size="sm" variant="ghost" label="Next lines" isDisabled={current === pages - 1}
          icon={<Glyph path="M6 4l4 4-4 4" />} onClick={() => change(1)} />
      </nav>}
    </section>
  );
}

export function Changes({ c, side }) {
  const patch = c.diff;
  const [query, setQuery] = useState('');
  const [path, setPath] = useState(null);
  const key = 'scranton.changes.open.' + c.runId;
  const [expanded, setExpanded] = useState(() => readPrefs(key).files !== false);
  const agents = useMemo(() => new Map(c.files.map(f => [f.path, f])), [c.files]);
  const term = query.trim().toLowerCase();
  const files = patch?.files.filter(f => match(f.path, agents.get(f.path)?.by, term)) ?? [];
  const integrated = (c.integrated ?? []).filter(f => match(f.path, agents.get(f.path)?.by, term));
  const reported = (c.reported ?? []).filter(f => match(f.path, f.by, term));
  const active = files.find(f => f.path === path) ?? files[0];
  const any = Boolean(patch || c.files.length || c.integrated?.length);
  const toggle = () => {
    setExpanded(!expanded);
    if (c.runId) savePrefs(key, { files: !expanded });
  };
  return (
    <>
      <p className="changes-undone" id="changes-undone" hidden={!c.undone}>{c.undone}</p>
      <p className="changes-note" id="changes-note" role="status" hidden={!c.note}>
        {c.note}
        {c.error && <Button size="sm" label="Retry" variant="ghost" onClick={side.retry} />}
        {c.approval && <Button size="sm" label="View details" variant="ghost" onClick={side.details} />}
      </p>
      {any && <HStack className="pv-module-tools change-tools" gap={1} vAlign="center" wrap="wrap">
        <button type="button" className="change-fold" aria-expanded={expanded} aria-controls="changes-list" onClick={toggle}>
          <Glyph path={expanded ? 'M4 6l4 4 4-4' : 'M6 4l4 4-4 4'} />Files
        </button>
        {patch && <Delta file={patch} />}
        {!!patch && patch.files.length > 1 && <CopyButton text={patch.text} what={c.truncated ? 'partial patch' : 'all changes'} label={c.truncated ? 'Copy partial' : 'Copy all'} />}
      </HStack>}
      {any && <section id="changes-list" hidden={!expanded}>
        <FilterField id="filter-changes" label="Filter files or agents" value={query} onChange={setQuery}
          onKeyDown={e => {
            if (e.key === 'Enter' || e.key === 'ArrowDown') document.querySelector('#changes-files button')?.focus();
          }} />
        <Files files={files} active={active} select={file => setPath(file.path)} integrated={integrated} reported={reported} agents={agents} />
      </section>}
      <p className="change-empty" id="changes-empty" hidden={!any || Boolean(active || integrated.length || reported.length)}>
        No files match this filter. <Button label="Clear" variant="ghost" size="sm" onClick={() => { setExpanded(true); setQuery(''); }} />
      </p>
      {active ? <Patch key={active.path} patch={patch} file={active} who={agents.get(active.path)} partial={c.truncated} />
        : <pre id="changes-diff" hidden />}
    </>
  );
}

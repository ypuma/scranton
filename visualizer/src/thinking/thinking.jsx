// Each agent owns one chronological transcript. Changing layout never remounts
// a transcript or changes the reader's follow and fold choices.
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Arrange, Glyph, ModuleTools, readPrefs, savePrefs, useModuleLayout } from '../shared/module-layout.jsx';
import { hasActivity, working, thinkingSummary, thinkingNote } from '/js/thinking-view.js';
import { KIND_WORD, groupTools, entryText, columnText } from '/js/thoughts.js';
import { jsonPayload, countLines, looksStructured, isFoldable } from '/js/long-text.js';
import { STATUS_GLYPH } from '/js/pipeline.js';
import { formatWhen } from '/js/format.js';
import { useStore } from '../use-store.js';
import { CopyButton, RichText } from '../shared/text.jsx';
import { FoldMore, clampOf } from '../shared/fold.jsx';

const FOLLOW_SLACK_PX = 24;
const FOCUS = 'M9.5 3.5h3v3M12.5 3.5l-4 4M6.5 12.5h-3v-3M3.5 12.5l4-4';
const COMPARE = 'M2 3h12v10H2z M8 3v10';
const When = ({ ts, className }) => <time className={className} dateTime={ts} title={ts}>{formatWhen(ts)}</time>;

function TextBlock({ x, open, pinned, onToggle, at }) {
  const lines = countLines(jsonPayload(x.text) ?? x.text);
  return (
    <article className="think-item copy-host" data-kind={x.kind} ref={at}>
      <div className="think-item-head">
        <span className="think-label">{KIND_WORD[x.kind]}</span>
        {x.ts && <When ts={x.ts} className="chat-time mono" />}
        <CopyButton text={x.text} what={KIND_WORD[x.kind].toLowerCase()} />
      </div>
      <div className="think-body md" data-clamp={clampOf({ lines, open, pinned })}><RichText text={x.text} /></div>
      {x.cut && <p className="chat-note">This block was shortened.</p>}
      <FoldMore lines={lines} open={open} pinned={pinned} onToggle={onToggle} />
    </article>
  );
}

// a run of tool calls: one list, a line per call
function ToolsBlock({ x, open, pinned, onToggle, at }) {
  const lines = x.calls.length;
  return (
    <section className="think-item copy-host" data-kind="tools" aria-label={`${x.calls.length} tool call${x.calls.length === 1 ? '' : 's'}`} ref={at}>
      <HStack className="think-item-head" vAlign="center" gap={2}>
        <small className="think-label">{lines} {lines === 1 ? 'tool call' : 'tool calls'}</small>
        <CopyButton text={() => entryText(x)} what="tool calls" />
      </HStack>
      <ul className="think-tools" data-clamp={clampOf({ lines, open, pinned })}>
        {x.calls.map((t) => <li key={t.id} className="think-tool">{t.ts ? <When ts={t.ts} className="think-tool-time" /> : <span className="think-tool-time" />}<span className="think-tool-text">{t.text}</span></li>)}
      </ul>
      <FoldMore lines={lines} open={open} pinned={pinned} onToggle={onToggle} />
    </section>
  );
}

// the block that is being written: its text replaced as it grows
function OpenBlock({ o }) {
  const body = `${o.cut ? '... ' : ''}${o.body}`;
  return (
    <article className="think-item copy-host" data-open="true" data-kind={o.kind} data-payload={String(looksStructured(o.body))}>
      <div className="think-item-head">
        <span className="think-label">{o.label}</span><span className="think-now">now</span>
        <CopyButton text={body} what="the block being written" />
      </div>
      {/* a plan or a result that arrives as JSON reads as code from its first line on */}
      <div className="think-body"><p className="think-text">{body}</p></div>
    </article>
  );
}

function activityLine(col) {
  const line = col.line ?? '';
  if (line.toLowerCase() === col.status) return '';
  const result = /^Finished: ([A-Z][A-Z_]+)$/.exec(line)?.[1];
  return result ? result[0] + result.slice(1).toLowerCase().replaceAll('_', ' ') : line;
}

function Column({ col, expanded, hidden, focused, comparing, slot, many, onToggle, onFocus }) {
  const panelId = useId();
  const scroll = useRef(null);
  const jumpRef = useRef(null);
  // the blocks the human opened or closed one by one, and how every other long block stands
  const [folds, setFolds] = useState(() => new Map());
  const [allOpen, setAllOpen] = useState(false);
  const [jumpHidden, setJumpHidden] = useState(true);
  // follow the newest block unless the reader scrolled back; kept while the column has no box
  const r = useRef({ follow: true, held: false, readTop: 0, seen: false, restore: null }).current;
  const laidOut = () => (scroll.current?.clientHeight ?? 0) > 0;
  const atBottom = () => scroll.current.scrollHeight - scroll.current.scrollTop - scroll.current.clientHeight <= FOLLOW_SLACK_PX;
  const showJump = () => {
    const hide = r.follow || !working(col) || !expanded;
    // the button is about to go: the column it belongs to takes the focus, not the page
    if (hide && document.activeElement === jumpRef.current) scroll.current.focus({ preventScroll: true });
    setJumpHidden(hide);
  };
  const toBottom = () => {
    scroll.current.scrollTop = scroll.current.scrollHeight;
    r.follow = true;
    r.held = false;
    showJump();
  };
  // Folding is reading, not new output: the place is taken before the page changes and given back after it.
  const hold = (anchor = null) => {
    const top = scroll.current.scrollTop;
    const offset = laidOut() && anchor ? anchor.getBoundingClientRect().top - scroll.current.getBoundingClientRect().top + top : top;
    r.follow = false;
    r.held = true;
    r.restore = () => {
      scroll.current.scrollTop = Math.min(top, Math.max(0, offset));
      r.readTop = scroll.current.scrollTop;
      showJump();
    };
  };
  // A collapsed agent can keep receiving output without formatting its history.
  const visible = expanded && !hidden;
  const [visited, setVisited] = useState(visible);
  useEffect(() => { if (visible) setVisited(true); }, [visible]);
  const entries = visible || visited ? groupTools(col.items) : [];
  const isOpen = (id) => folds.get(id) ?? allOpen;
  const toggle = (id, anchor) => (on) => {
    hold(anchor);
    setFolds((prev) => new Map(prev).set(id, on));
  };
  const long = entries.filter((x) => isFoldable(x.kind === 'tools' ? x.calls.length : countLines(jsonPayload(x.text) ?? x.text)));
  const all = long.length > 0 && long.every((x) => isOpen(x.id));
  useLayoutEffect(() => {
    if (r.restore) {
      const restore = r.restore;
      r.restore = null;
      restore();
      return;
    }
    // on screen again (the view was closed, or another agent had the width): a reader gets the place they left
    const shown = laidOut();
    if (shown && !r.seen && !r.follow) scroll.current.scrollTop = r.readTop;
    r.seen = shown;
    if (shown && r.follow) toBottom();
    else showJump();
  });
  const onScroll = () => {
    if (!laidOut()) return;
    r.follow = !r.held && atBottom();
    r.readTop = scroll.current.scrollTop;
    showJump();
  };
  // a real scroll gesture may resume following; the scroll events of a fold's layout may not
  const gesture = () => { r.held = false; };
  const blocks = useRef(new Map());
  const available = Boolean(col.items.length || col.open);
  const caption = [col.name, col.role, col.status].filter(Boolean).join(', ');
  const line = activityLine(col);
  const count = col.items.length;
  return (
    <section className="think-col" data-col={col.id} data-status={col.status} data-live={String(working(col))}
      data-expanded={expanded} data-slot={slot} aria-label={caption} hidden={hidden}>
      <header className="think-head">
        <h3 className="think-heading">
          <button type="button" className="think-disclosure" aria-controls={panelId} aria-expanded={expanded}
            aria-label={caption} aria-disabled={focused || comparing || undefined} tabIndex={focused || comparing ? -1 : 0} onClick={onToggle}>
            <span className="act-glyph" aria-hidden="true">{STATUS_GLYPH[col.status] ?? '○'}</span>
            <span className="think-name" title={[col.name, col.about].filter(Boolean).join(' · ')}>{col.name}</span>
            {col.role && <span className="act-role" title={col.role}>{col.role}</span>}
            <span className="act-status">{col.status}</span>
          </button>
        </h3>
        <HStack className="think-sub" gap={2} vAlign="center" wrap="wrap">
          {line && <p className="think-line" title={col.line}>{line}</p>}
          {(!line || !expanded) && count > 0 && <small className={line ? 'think-count' : 'think-line'}>{count} {count === 1 ? 'entry' : 'entries'}</small>}
          <div className="think-col-tools" hidden={!expanded}>
            <button type="button" className="msg-more think-expand" hidden={long.length === 0} data-all={String(all)}
              aria-label={`${all ? 'Collapse' : 'Expand'} long blocks for ${col.name}`}
              onClick={() => { hold(); setAllOpen(!all); setFolds(new Map()); }}>{all ? 'Collapse all' : 'Expand all'}</button>
            {available && <CopyButton text={() => columnText(col)} what={`all of ${col.name}`} label="Copy all" />}
            <button type="button" className="icon-btn think-only" hidden={!many || focused} aria-label={`Focus ${col.name}`}
              title={`Focus ${col.name}`} onClick={onFocus}><Glyph path={FOCUS} /></button>
          </div>
        </HStack>
      </header>
      {/* it grows many times a second while its agent works: never read out as it changes */}
      <div className="think-scroll" tabIndex={0} aria-live="off" id={panelId} hidden={!expanded} aria-label={`What ${col.name} thought and did, oldest first`} ref={scroll}
        onScroll={onScroll} onWheel={gesture} onTouchMove={gesture} onPointerDown={gesture}
        onKeyDown={(ev) => { if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(ev.key)) gesture(); }}>
        <p className="placeholder" hidden={available}>{working(col) ? 'Waiting for the first block…' : 'Nothing recorded for this agent.'}</p>
        {entries.map((x, i) => {
          // the newest block of an agent at work may still grow and is the one being read: it is not folded
          const pinned = working(col) && !col.open && i === entries.length - 1;
          const props = { x, open: isOpen(x.id), pinned, onToggle: (on) => toggle(x.id, blocks.current.get(x.id))(on), at: (n) => { if (n) blocks.current.set(x.id, n); else blocks.current.delete(x.id); } };
          return x.kind === 'tools' ? <ToolsBlock key={x.id} {...props} /> : <TextBlock key={x.id} {...props} />;
        })}
        {visible && col.open && <OpenBlock o={col.open} />}
      </div>
      <button type="button" className="jump" hidden={jumpHidden} ref={jumpRef} onClick={toBottom}>Jump to latest</button>
    </section>
  );
}

function AgentPicker({ label, items, selected, pick }) {
  return (
    <label className="think-picker">
      <select aria-label={label} value={selected} onChange={e => pick(e.target.value)}>
        {items.map(({ name, title, col }) => <option key={name} value={name} title={col.role}>{title}</option>)}
      </select>
    </label>
  );
}

function AgentModules({ columns, runId, live, off }) {
  const key = 'scranton.thinking.open.' + runId;
  const [opened, setOpened] = useState(() => readPrefs(key));
  const [selection, setSelection] = useState([]);
  const [slot, setSlot] = useState(0);
  const backTo = useRef(null);
  const list = useRef(null);
  const back = useRef(null);
  const items = columns.filter(hasActivity).map(col => ({ name: col.id, title: col.name, col }));
  const idle = columns.filter(c => !hasActivity(c)).map(c => c.name);
  const layout = useModuleLayout('scranton.thinking.layout', items.map(m => m.name), items);
  const { ordered, list: asList, editing, move } = layout;
  const many = items.length > 1;
  const valid = many && selection.every(id => items.some(item => item.name === id));
  const comparing = valid && selection.length === 2;
  const focused = valid && selection.length === 1;
  const mode = comparing ? 'compare' : focused ? 'focus' : 'modules';
  const note = thinkingNote({ runId, columns, live, off });
  const starter = items.find(m => working(m.col)) ?? (!live && items.length === 1 ? items[0] : null);
  const isOpen = id => opened[id] === true;
  const all = items.every(m => isOpen(m.name));
  const update = patch => {
    const next = { ...opened, ...patch };
    setOpened(next);
    savePrefs(key, next);
  };

  // A starter opens once. A later update never takes over or overrides a fold.
  useLayoutEffect(() => {
    if (runId && starter && !Object.keys(opened).length) update({ [starter.name]: true });
  }, [runId, starter?.name]);
  useLayoutEffect(() => {
    if (!valid && selection.length) setSelection([]);
    if (mode !== 'modules') back.current?.focus({ preventScroll: true });
    else if (backTo.current) {
      const col = [...list.current.children].find(el => el.dataset.col === backTo.current);
      col?.querySelector('.think-disclosure')?.focus();
      backTo.current = null;
    }
  }, [mode]);
  const choose = (index, id) => {
    if (selection[index] === id) return;
    if (selection.includes(id)) setSelection([...selection].reverse());
    else setSelection(selection.map((old, i) => i === index ? id : old));
    setSlot(index);
  };
  const compare = () => {
    const ids = ordered.map(m => m.name);
    const selected = ids.filter(isOpen);
    setSelection([...selected, ...ids.filter(id => !isOpen(id))].slice(0, 2));
    setSlot(0);
  };
  const leave = () => {
    backTo.current = selection[comparing ? slot : 0];
    setSelection([]);
  };
  return (
    <>
      {items.length > 0 && mode === 'modules' && (many || editing) && (
        <ModuleTools layout={layout} heading="Agents" all={all}
          toggleAll={() => update(Object.fromEntries(items.map(m => [m.name, !all])))}>
          <Button size="sm" label="Compare" variant="ghost" icon={<Glyph path={COMPARE} />} onClick={compare} />
        </ModuleTools>
      )}
      {(focused || comparing) && (
        <HStack className="think-selection" gap={2} vAlign="center" wrap="wrap">
          <button className="think-back" type="button" ref={back} onClick={leave}>
            <Glyph path="M10 3 5 8l5 5" /> All agents
          </button>
          {selection.map((id, i) => (
            <AgentPicker key={i} items={ordered} label={focused ? 'Focused agent' : i ? 'Second agent' : 'First agent'}
              selected={id} pick={next => choose(i, next)} />
          ))}
          {comparing && (
            <HStack className="think-switch" gap={1} role="group" aria-label="Visible agent">
              {selection.map((id, i) => (
                <button key={id} type="button" aria-pressed={slot === i} onClick={() => setSlot(i)}>
                  {ordered.find(m => m.name === id).title}
                </button>
              ))}
            </HStack>
          )}
        </HStack>
      )}
      {note && <p className="think-note" id="think-note">{note}</p>}
      {editing && items.length > 0 && <Arrange items={ordered} move={move} />}
      <div className="think-cols" id="think-cols" ref={list} data-mode={mode} data-layout={asList ? 'list' : 'grid'}
        data-current={slot} hidden={editing || !items.length}>
        {ordered.map(({ col, name }) => (
          <Column key={name} col={col} expanded={mode !== 'modules' || isOpen(name)} many={many}
            slot={selection.indexOf(name)} comparing={comparing} focused={focused}
            hidden={mode !== 'modules' && !selection.includes(name)}
            onToggle={mode === 'modules' ? () => update({ [name]: !isOpen(name) }) : undefined}
            onFocus={() => setSelection([name])} />
        ))}
      </div>
      {idle.length > 0 && items.length > 0 && !editing && mode === 'modules' && (
        <p className="think-idle" title={idle.join(', ')}>{live ? 'No activity yet' : 'No activity recorded'} · {idle.join(', ')}</p>
      )}
    </>
  );
}

export function ThinkingView({ think }) {
  const s = useStore(think);
  const { runId = null, columns = [], off = false, live = false } = s.data;
  useEffect(() => {
    if (s.focus) document.getElementById('think-title')?.focus();
  }, [s.focus]);
  return (
    <section className="think" id="think-view" aria-labelledby="think-title" hidden={!s.open}>
      <header className="think-top">
        <h2 id="think-title" tabIndex={-1}>Thinking</h2>
        <small id="think-aside">{thinkingSummary(columns.filter(hasActivity))}</small>
        <IconButton id="think-close" variant="ghost" size="sm" label="Close the Thinking view" icon={<Glyph path="M4 4l8 8M12 4l-8 8" />} onClick={() => think.leave()} />
      </header>
      <AgentModules key={s.epoch + ':' + runId} columns={columns} runId={runId} off={off} live={live} />
    </section>
  );
}

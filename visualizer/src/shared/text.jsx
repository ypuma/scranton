// Long text made readable in the islands, on the pure helpers of public/js/long-text.js, copy.js, chat-markdown.js
// and agent-live.js: a path that wraps between its folders, a copy button that
// says for a moment how it went, a code block whose wrapped lines keep their indent, the Markdown subset of a model's
// text (a whole-text JSON payload as code), and the live tail of an agent. Model text is only ever a text child.
import { useEffect, useRef, useState } from 'react';
import { copyText, COPIED_MS } from '/js/copy.js';
import { pathParts, codeLines, richBlocks } from '/js/long-text.js';
import { tailIsLong, FILE_WORD } from '/js/agent-live.js';


// the path as text that wraps after a separator and is said whole by its title
export function PathText({ path, className = 'path mono' }) {
  return (
    <span className={className} title={path}>
      {pathParts(path).map((part, i) => (
        // eslint-disable-next-line react/no-array-index-key -- parts of one path, in order
        <span key={i}>{i > 0 && <wbr />}{part}</span>
      ))}
    </span>
  );
}

// text: what is copied, or a function asked for it at the click; what: the end of its name ("Copy <what>");
// label: a visible word beside the icon
export function CopyButton({ text, what = 'text', label = '' }) {
  const [state, setState] = useState('idle');
  const timer = useRef(0);
  useEffect(() => () => clearTimeout(timer.current), []);
  const name = state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : `Copy ${what}`;
  const click = async (ev) => {
    // it sits in rows and summaries that react to a click themselves
    ev.stopPropagation();
    ev.preventDefault();
    let ok = false;
    try {
      ok = (await copyText(typeof text === 'function' ? text() : text)) === true;
    } catch {
      ok = false;
    }
    clearTimeout(timer.current);
    setState(ok ? 'copied' : 'failed');
    timer.current = setTimeout(() => setState('idle'), COPIED_MS);
  };
  return (
    <button type="button" className="copy-btn" data-state={state} aria-label={name} title={name} onClick={click}>
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <path className="copy-ico" d="M5.5 5.5h7v8h-7zM10.5 3.5v-1h-7v8h1" />
        <path className="copy-ok" d="M3.5 8.5l3 3 6-7" />
        <path className="copy-no" d="M4 4l8 8M12 4l-8 8" />
      </svg>
      {label && <span className="copy-btn-label">{state === 'idle' ? label : name}</span>}
    </button>
  );
}

// one element per line, so a line that wraps continues under its own indent; copy: the name of what its button
// copies ('' for none); source: what is copied when that is not the text shown
export function CodeBlock({ text, lang = '', copy = 'code', source = text }) {
  const lines = codeLines(text);
  return (
    <pre className={copy ? 'code-block copy-host' : 'code-block'} data-lang={lang || undefined}>
      <code>
        {lines.map((l, i) => (
          // eslint-disable-next-line react/no-array-index-key -- lines of one text, in order
          <span key={i} className="code-line" style={l.indent ? { '--indent': String(l.indent) } : undefined}>{i < lines.length - 1 ? `${l.text}\n` : l.text}</span>
        ))}
      </code>
      {copy && <CopyButton text={source} what={copy} />}
    </pre>
  );
}

function Inline({ spans }) {
  return spans.map((s, i) => {
    // plain text, as a text node: no element of its own
    if (s.type === 'text') return s.text;
    // eslint-disable-next-line react/no-array-index-key -- spans of one line, in order
    if (s.type === 'code') return <code key={i}>{s.text}</code>;
    // eslint-disable-next-line react/no-array-index-key
    return <strong key={i}><Inline spans={s.spans} /></strong>;
  });
}

function List({ block }) {
  const Tag = block.type;
  return (
    <Tag start={block.type === 'ol' && block.start !== 1 ? block.start : undefined}>
      {block.items.map((it, i) => (
        // eslint-disable-next-line react/no-array-index-key -- items of one list, in order
        <li key={i}><Inline spans={it.spans} />{it.lists.map((l, j) => <List key={j} block={l} />)}</li>
      ))}
    </Tag>
  );
}

// blocks of parseMarkdown (or richBlocks); code blocks keep their indent and get a copy button
export function Blocks({ blocks, copyWhole = null }) {
  return blocks.map((b, i) => {
    const key = i;
    if (b.type === 'ul' || b.type === 'ol') return <List key={key} block={b} />;
    if (b.type === 'rule') return <hr key={key} />;
    if (b.type === 'code') return <CodeBlock key={key} text={b.text} lang={b.lang} copy={b.lang === 'json' && copyWhole ? 'JSON' : 'code'} source={b.lang === 'json' && copyWhole ? copyWhole : b.text} />;
    // the page's own headings are h1 and h2, so a message starts at h3
    const Tag = b.type === 'h' ? `h${b.level + 2}` : 'p';
    return <Tag key={key}><Inline spans={b.spans} /></Tag>;
  });
}

// what a model wrote: the Markdown subset, its code blocks, a whole-text payload as one code block
export function RichText({ text }) {
  return <Blocks blocks={richBlocks(text)} copyWhole={text} />;
}

// The tail of what an agent's model is producing (reasoning, else its answer), clamped to its newest lines, and
// the files it last touched. open/onToggle: whether its whole text is shown, kept by the owner so a redraw keeps it.
// The box is no live region: it changes many times a second.
export function LiveBlock({ agent, open = false, onToggle }) {
  const t = agent.text;
  if (!t && !agent.note && !agent.files.length) return null;
  const long = tailIsLong(t);
  const isOpen = long && open;
  return (
    <div className="live" data-kind={t?.kind} data-open={isOpen || undefined}>
      {t && <span className="live-label">{t.label}</span>}
      {/* the head was dropped on the way: said by an ellipsis, never by cutting a word in the page */}
      {t && <p className="live-body mono" aria-live="off"><span className="live-text">{`${t.cut ? '... ' : ''}${t.body}`}</span></p>}
      {long && (
        <button type="button" className="msg-more live-more" aria-expanded={isOpen} onClick={() => onToggle?.(!isOpen)}>
          {isOpen ? 'Show less' : `Show all of the ${t.label.toLowerCase()}`}
        </button>
      )}
      {agent.note && <p className="live-note">{agent.note}</p>}
      {agent.files.length > 0 && (
        <ul className="live-files" aria-label={`Recent files of ${agent.name}`}>
          {agent.files.map((f) => (
            <li key={`${f.kind}:${f.path}`}><span className="live-kind">{FILE_WORD[f.kind] ?? f.kind}</span><span className="live-path mono" title={f.path}>{f.path}</span></li>
          ))}
        </ul>
      )}
    </div>
  );
}

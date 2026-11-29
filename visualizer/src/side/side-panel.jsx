// The side panel beside the main column: the Plan, the Browser (a dev server on this computer in a sandboxed frame)
// or the Changes of the run on screen, drawn from public/js/side-panel.js with the ids and classes of the older page.
import { useEffect, useRef } from 'react';
import { TITLES } from '/js/side-panel.js';
import { useStore } from '../use-store.js';
import { CopyButton, PathText } from '../shared/text.jsx';
import { Plan } from '../shared/plan.jsx';

const Icon = ({ d, round = false }) => <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d={d} fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap={round ? 'round' : undefined} strokeLinejoin="round" /></svg>;

function Browser({ side, b }) {
  const frame = useRef(null);
  const first = useRef(true);
  // Reload: the same address assigned again loads it again, wherever the page inside went since
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (frame.current && b.shown) frame.current.src = b.shown;
  }, [b.reload]);
  return (
    <>
      <form className="browser-bar" id="browser-form" noValidate onSubmit={(ev) => { ev.preventDefault(); side.submit(); }}>
        <label className="sr-only" htmlFor="browser-url">Address of a dev server on this computer</label>
        <input id="browser-url" className="mono" type="text" inputMode="url" maxLength={2048} spellCheck={false} autoComplete="off" autoCapitalize="off"
          placeholder="http://localhost:3000" aria-describedby="browser-status" aria-invalid={b.invalid || undefined} value={b.url} onChange={(ev) => side.input(ev.target.value)} />
        <button type="submit" className="btn btn-small btn-primary" id="browser-go">Open</button>
        <button type="button" className="icon-btn" id="browser-reload" aria-label="Reload the preview" title="Reload the preview" hidden={!b.shown} onClick={() => side.reload()}>
          <Icon d="M13 8a5 5 0 1 1-1.6-3.7M13 2.5v2.6h-2.6" round />
        </button>
      </form>
      <p className="hint form-status" id="browser-status" role="status" aria-live="polite" data-tone={b.status.tone}>{b.status.text}</p>
      <div className="browser-stage">
        <p className="chart-empty browser-empty" id="browser-empty" hidden={Boolean(b.shown)}>Enter the address of a dev server on this computer, such as http://localhost:3000, to see what the agents built.</p>
        {/* no top navigation, no popups, and nothing loads until an address is opened */}
        <iframe className="browser-frame" id="browser-frame" title="Web preview" sandbox="allow-scripts allow-same-origin allow-forms" referrerPolicy="no-referrer"
          hidden={!b.shown} src={b.shown || undefined} ref={frame} />
      </div>
    </>
  );
}

function Changes({ c }) {
  const d = c.diff;
  return (
    <>
      <p className="changes-undone" id="changes-undone" hidden={!c.undone}>{c.undone}</p>
      <p className="hint changes-note" id="changes-note" hidden={!c.note}>{c.note}</p>
      <ul className="changes-files" id="changes-files" aria-label="Changed files" hidden={!c.files.length}>
        {c.files.map((f) => <li key={f.path}><PathText path={f.path} className="changes-path mono" /><span className="changes-by">{`${f.kind} by ${f.by}`}</span></li>)}
      </ul>
      <p className="placeholder" id="changes-empty" hidden={!c.none}>No file has been changed in this run yet</p>
      {/* the diff's own header: it stays in sight while the diff scrolls under it, and copies the diff as it was written */}
      {d && (
        <div className="out-head">
          <h3 className="out-title">Diff</h3>
          <span className="section-aside">{`${d.count} line${d.count === 1 ? '' : 's'}`}</span>
          <CopyButton text={d.text} what="the diff" label="Copy" />
        </div>
      )}
      <pre className="pv-diff changes-diff" id="changes-diff" tabIndex={0} aria-label="Diff of the run" hidden={!d}>
        {d && d.lines.map((l, i) => <span key={i} className="dl" data-kind={l.kind}>{l.text}</span>)}
        {d?.more > 0 && <span className="dl">{`... ${d.more} more lines`}</span>}
      </pre>
    </>
  );
}

export function SidePanel({ side }) {
  const s = useStore(side);
  useEffect(() => {
    if (s.focus.to) document.getElementById(s.focus.to)?.focus();
  }, [s.focus.seq]);
  return (
    <aside className="side" id="side-panel" aria-labelledby="side-title" hidden={!s.open}>
      <header className="side-head">
        <h2 id="side-title" tabIndex={-1}>{TITLES[s.open] ?? ''}</h2>
        <span className="section-aside" id="side-aside">{s.open ? s.asides[s.open] : ''}</span>
        <button type="button" className="icon-btn" id="side-close" aria-label="Close the side panel" title="Close the side panel" onClick={() => side.close()}><Icon d="M6 4l4 4-4 4" /></button>
      </header>
      <section className="side-view plan-view" id="side-plan" aria-label="Plan of this run" hidden={s.open !== 'plan'}>
        <div id="plan-body">{s.plan.items.length > 0 && <Plan items={s.plan.items} />}</div>
        <p className="placeholder" id="plan-empty" hidden={s.plan.items.length > 0}>No plan yet. It appears here once the planner has written it.</p>
      </section>
      <section className="side-view browser" id="side-browser" aria-label="Web preview" hidden={s.open !== 'browser'}>
        <Browser side={side} b={s.browser} />
      </section>
      <section className="side-view changes" id="side-changes" aria-label="Changes of this run" hidden={s.open !== 'changes'}>
        <Changes c={s.changes} />
      </section>
    </aside>
  );
}

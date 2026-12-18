// The side panel beside the main column: the Plan, the Browser (a dev server on this computer in a sandboxed frame)
// or the Changes of the run on screen, drawn from public/js/side-panel.js with the ids and classes of the older page.
import { PanelDivider } from '../shared/panel-divider.jsx';
import { useEffect, useState } from 'react';
import { HStack } from '@astryxdesign/core/HStack';
import { VStack } from '@astryxdesign/core/VStack';
import { IconButton } from '@astryxdesign/core/IconButton';
import { TITLES } from '/js/side-panel.js';
import { useStore } from '../use-store.js';
import { Glyph } from '../shared/module-layout.jsx';
import { Changes } from './changes.jsx';
import { PlanPanel } from './plan.jsx';

function Browser({ side, b, replay }) {
  const [compact, setCompact] = useState(false);
  return (
    <>
      <form className="browser-bar" id="browser-form" noValidate onSubmit={ev => { ev.preventDefault(); side.submit(); }}>
        <label className="sr-only" htmlFor="browser-url">Address of a dev server on this computer</label>
        <input id="browser-url" className="mono" type="text" inputMode="url" maxLength={2048} spellCheck={false} autoComplete="off" autoCapitalize="off"
          placeholder="localhost:3000" aria-describedby="browser-status" aria-invalid={b.invalid || undefined}
          value={b.url} onChange={ev => side.input(ev.target.value)}
          onKeyDown={e => {
            if (e.key === 'Escape' && b.shown && b.shown !== b.url) {
              e.preventDefault(); e.stopPropagation(); side.input(b.shown);
            }
          }} />
        <button type="submit" className="btn btn-small btn-primary" id="browser-go">Open</button>
        {b.shown && <>
          <IconButton id="browser-reload" label="Reload the preview" size="sm" variant="ghost"
            icon={<Glyph path="M13 8a5 5 0 1 1-1.6-3.7M13 2.5v2.6h-2.6" />} onClick={side.reload} />
          <IconButton id="browser-stop" label="Stop preview" size="sm" variant="ghost"
            icon={<Glyph path="M4 4h8v8H4z" />} onClick={() => side.stop()} />
        </>}
      </form>
      <p className="form-status" id="browser-status" role="status" aria-live="polite" data-tone={b.status.tone}
        hidden={!b.status.text}>{b.status.text}</p>
      <section className="browser-stage" data-width={compact ? 'compact' : 'fit'}>
        {!b.shown && <VStack id="browser-empty" gap={2} hAlign="center">
          <Glyph path="M1.5 3h13v10h-13z M2 6h12 M4 4.5h.2M6 4.5h.2" />
          <h3>Local preview</h3>
          <p>Start your dev server, then enter its address above.</p>
          <kbd>localhost:3000</kbd>
        </VStack>}
        {/* Assign a fresh frame on repeat opens, even for the same URL or a hash route. */}
        {b.shown && <iframe className="browser-frame" id="browser-frame" title="Web preview" sandbox="allow-scripts allow-same-origin allow-forms" referrerPolicy="no-referrer"
          src={b.shown} key={b.reload} />}
      </section>
      {b.shown && <HStack className="browser-caption" gap={1} vAlign="center" wrap="wrap">
        <small>{replay ? 'Live preview during replay' : 'Local server'}</small>
        <button type="button" aria-pressed={!compact} onClick={() => setCompact(false)}>Fit</button>
        <button type="button" aria-pressed={compact} title="Limit the preview to 375 pixels" onClick={() => setCompact(true)}>Narrow</button>
      </HStack>}
    </>
  );
}

export function SidePanel({ side }) {
  const s = useStore(side);
  useEffect(() => {
    if (s.focus.to) document.getElementById(s.focus.to)?.focus();
  }, [s.focus.seq]);
  return (
    <>
      {s.open && <PanelDivider key={s.open} panel={s.open} />}
      <aside className="side" id="side-panel" aria-labelledby="side-title" hidden={!s.open}>
        <header className="side-head">
          <h2 id="side-title" tabIndex={-1}>{TITLES[s.open] ?? ''}</h2>
          <small className="section-aside" id="side-aside">{s.open ? s.asides[s.open] : ''}</small>
          <button type="button" className="icon-btn" id="side-close" aria-label="Close the side panel" title="Close the side panel" onClick={() => side.close()}><Glyph path="M6 4l4 4-4 4" /></button>
        </header>
        <section className="side-view plan-view" id="side-plan" aria-label="Plan of this run" hidden={s.open !== 'plan'}>
          <PlanPanel key={s.plan.runId} plan={s.plan} onDetails={side.details} />
        </section>
        <section className="side-view browser" id="side-browser" aria-label="Web preview" hidden={s.open !== 'browser'}>
          <Browser side={side} b={s.browser} replay={s.replay} />
        </section>
        <section className="side-view changes" id="side-changes" aria-label="Changes of this run" hidden={s.open !== 'changes'}>
          {s.open === 'changes' && <Changes key={s.changes.runId} c={s.changes} side={side} />}
        </section>
      </aside>
    </>
  );
}

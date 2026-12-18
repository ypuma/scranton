import { useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { IconButton } from '@astryxdesign/core/IconButton';
import { VStack } from '@astryxdesign/core/VStack';
import { revealBidi } from '/js/pipeline-model.js';
import { Glyph, readPrefs, savePrefs } from '../shared/module-layout.jsx';

const CIRCLE = 'M14 8a6 6 0 1 1-12 0 6 6 0 1 1 12 0';
const ICONS = {
  done: CIRCLE + ' M5 8l2 2 4-4',
  skipped: CIRCLE + ' M5.5 8h5',
  todo: CIRCLE,
  in_progress: CIRCLE + ' M8 5a3 3 0 1 1-3 3',
  in_review: 'M1 8Q8-2 15 8 8 18 1 8ZM10 8a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
  blocked: CIRCLE + ' M8 5v3.5m0 2.4v.1',
  plan: 'M2 3.5h1m3 0h8M2 8h1m3 0h8M2 12.5h1m3 0h8',
  answer: 'M2 3h12v8H7l-4 3v-3H2z M5 6h6M5 8.5h4',
  cards: 'M2 2h12v4.5H2z M2 9.5h12V14H2z',
  list: 'M2 3h12M2 8h12M2 13h12',
};
const tone = m => ['failed', 'lane failed', 'blocked'].includes(m.state) ? 'blocked' : m.state === 'skipped' ? 'skipped' : m.column;
const active = m => tone(m) === 'in_progress' || m.state === 'in review';
const initial = m => active(m) || tone(m) === 'blocked' || m.state === 'waiting';
const LAYOUT = 'scranton.plan.layout';

function Empty({ plan, onDetails }) {
  const [title, caption] = !plan.runId ? ['Select a run', 'Its plan will appear here.']
    : plan.direct ? ['Direct answer', 'This question was answered without a plan.']
    : plan.live && !plan.notice ? ['Planning', 'The plan will appear here when it’s ready.']
    : ['No plan recorded', plan.notice || 'This run has no saved plan.'];
  return (
    <VStack id="plan-empty" gap={2} hAlign="center" role="status">
      <Glyph path={plan.direct ? ICONS.answer : ICONS.plan} />
      <h3>{title}</h3>
      <p>{caption}</p>
      {plan.runId && plan.word === 'step' && <Button variant="ghost" size="sm" label="View details" onClick={onDetails} />}
    </VStack>
  );
}

function Group({ title, items, render = x => x }) {
  if (!items?.length) return null;
  return (
    <section className="plan-group">
      <h4 className="pv-h">{title} · {items.length}</h4>
      <ul className="plan-criteria" aria-label={title}>
        {items.map((item, i) => <li key={i}>{render(item)}</li>)}
      </ul>
    </section>
  );
}

function Overview({ info, open, onToggle }) {
  return (
    <details className="pv-disclosure plan-overview" open={open}>
      <summary aria-expanded={open} onClick={onToggle}>
        <Glyph path={ICONS.plan} /><strong>Overview</strong>
        {!!info.risks?.length && <small>{info.risks.length} {info.risks.length === 1 ? 'risk' : 'risks'}</small>}
      </summary>
      <VStack gap={3} className="plan-content">
        {info.summary && <p>{info.summary}</p>}
        <Group title="Acceptance criteria" items={info.criteria} render={c =>
          <>{c.id && <code>{c.id} </code>}{c.text}{c.verifiedBy && <small> · {c.verifiedBy}</small>}</>} />
        <Group title="Risks" items={info.risks} render={r =>
          <>{r.severity && <strong>{r.severity} · </strong>}{r.description}{r.mitigation && <p>Mitigation — {r.mitigation}</p>}</>} />
        <Group title="Assumptions" items={info.assumptions} />
      </VStack>
    </details>
  );
}

function ItemContent({ item, criteria, byId, jump }) {
  const { description, reason, note, dependsOn, files } = item;
  const showNote = note && !files.length && !(dependsOn.length && note === 'after ' + dependsOn.join(', '));
  return (
    <VStack gap={3} className="plan-content">
      {description && <p>{description}</p>}
      {reason && <p className="plan-reason">{reason}</p>}
      <Group title="Acceptance criteria" items={item.criteria} render={c => criteria.get(c) || c} />
      <Group title="Planned files" items={files} render={file =>
        <><small>{file.action} </small><bdi>{revealBidi(file.path)}</bdi></>} />
      {!!dependsOn.length && <HStack className="plan-links" vAlign="center" gap={1} wrap="wrap">
        <small>Depends on</small>
        {dependsOn.map((id, i) => {
          const dep = byId.get(id);
          return dep ? <Button key={i} size="sm" variant="ghost" className="plan-dependency"
            label={id + ' · ' + dep.item.title} onClick={() => jump(dep)} /> : <code key={i}>{id}</code>;
        })}
      </HStack>}
      {showNote && <p className="plan-note">{note}</p>}
    </VStack>
  );
}

// Choices belong to a run. A poll updates status in place. Only an explicit jump moves focus.
export function PlanPanel({ plan, onDetails }) {
  const { items, overview: info, runId, word } = plan;
  const key = 'scranton.plan.open.' + runId;
  const [prefs, setPrefs] = useState(() => readPrefs(key));
  const [list, setList] = useState(() => readPrefs(LAYOUT).list === true);
  const [target, setTarget] = useState(null);
  const rows = useRef(new Map());
  useLayoutEffect(() => {
    if (!target) return;
    const node = rows.current.get(target.name);
    node?.focus({ preventScroll: true });
    node?.scrollIntoView({ block: 'start' });
  }, [target]);

  const overview = Boolean(info && (info.summary || info.criteria?.length || info.risks?.length || info.assumptions?.length));
  if (!items.length && !overview) return <><section id="plan-body" hidden /><Empty plan={plan} onDetails={onDetails} /></>;
  const criteria = new Map(info?.criteria?.map(c => [c.id, c.text]));
  const modules = items.map((item, i) => ({ item, name: 'item.' + (item.id || i), label: item.id || String(i + 1) }));
  const byId = new Map(modules.map(mod => [mod.item.id, mod]));
  const expanded = ({ name, item }) => typeof prefs[name] === 'boolean' ? prefs[name] : initial(item);
  const all = modules.every(expanded) && (!overview || prefs.overview === true);
  const current = plan.live && (modules.find(m => tone(m.item) === 'in_progress') ?? modules.find(m => active(m.item)));
  const done = items.filter(m => tone(m) === 'done').length;
  function change(patch) {
    const next = { ...prefs, ...patch };
    setPrefs(next);
    if (runId) savePrefs(key, next);
  }
  function toggleAll() {
    change({ ...(overview ? { overview: !all } : {}), ...Object.fromEntries(modules.map(m => [m.name, !all])) });
  }
  function jump(mod) {
    change({ [mod.name]: true });
    setTarget(mod);
  }
  const toggle = (name, open) => e => { e.preventDefault(); change({ [name]: !open }); };
  return (
    <section id="plan-body" data-layout={list ? 'list' : 'cards'}>
      <p id="plan-empty" hidden />
      <header className="plan-progress">
        <HStack className="pv-module-tools" gap={1} vAlign="center" wrap="wrap">
          <strong className="plan-count" role="status">{items.length ? done + ' of ' + items.length + ' done' : 'Overview'}</strong>
          <Button className="plan-toggle" size="sm" variant="ghost" label={all ? 'Collapse all' : 'Expand all'} onClick={toggleAll} />
          <IconButton size="sm" variant="ghost" label={list ? 'Use card layout' : 'Use list layout'}
            icon={<Glyph path={list ? ICONS.cards : ICONS.list} />}
            onClick={() => { setList(!list); savePrefs(LAYOUT, { list: !list }); }} />
        </HStack>
        {!!items.length && <nav className="plan-segments" aria-label={'Jump to ' + word}>
          {modules.map(mod => {
            const { item, name, label } = mod;
            const title = [label, item.title, item.state].filter(Boolean).join(' · ');
            return <button type="button" key={name} data-tone={tone(item)} title={title} aria-label={'Jump to ' + title}
              onClick={() => jump(mod)} />;
          })}
        </nav>}
        {current && <button type="button" className="plan-current" onClick={() => jump(current)}>
          <Glyph path={ICONS[tone(current.item)]} /><strong>Jump to current</strong><small>{current.label} · {current.item.title}</small>
        </button>}
      </header>
      <section className="plan-scroll" aria-label="Plan contents">
        {(plan.notice || plan.note) && <VStack gap={1} className="plan-notice">
          {plan.notice && <p>{plan.notice}</p>}
          {plan.approval && <Button size="sm" variant="ghost" label="View details" onClick={onDetails} />}
          {plan.note && <small>{plan.note}</small>}
        </VStack>}
        {overview && <Overview info={info} open={prefs.overview === true} onToggle={toggle('overview', prefs.overview === true)} />}
        <ol className="plan" aria-label={word === 'step' ? 'Steps' : 'Milestones'}>
          {modules.map(mod => {
            const { item, name, label } = mod;
            const open = expanded(mod);
            const preview = item.reason || item.description || item.note || item.criteria[0];
            return (
              <li key={name} className="plan-item" data-tone={tone(item)}>
                <Glyph path={ICONS[tone(item)] ?? CIRCLE} />
                <details open={open} className="pv-disclosure">
                  <summary ref={el => { if (el) rows.current.set(name, el); else rows.current.delete(name); }}
                    aria-expanded={open} onClick={toggle(name, open)} title={[label, item.title, item.state].filter(Boolean).join(' · ')}>
                    <code className="plan-id">{label}</code>
                    <strong className="plan-title">{item.title || label}</strong>
                    {item.state && <small className="plan-state">{item.state}</small>}
                    {!open && preview && <small className="plan-preview">{preview}</small>}
                  </summary>
                  <ItemContent item={item} criteria={criteria} byId={byId} jump={jump} />
                </details>
              </li>
            );
          })}
        </ol>
      </section>
    </section>
  );
}

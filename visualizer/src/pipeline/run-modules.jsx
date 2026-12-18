import { useState } from 'react';
import { VStack } from '@astryxdesign/core/VStack';
import { Arrange, Glyph, ModuleTools, readPrefs, savePrefs, useModuleLayout } from '../shared/module-layout.jsx';

const LAYOUT = 'scranton.details.layout';
// Key order is the initial reading order, independent of artifact arrival.
const ICONS = {
  work: 'M2 3h12v10H2z M6 3v10m4-10v10',
  agents: 'M9 5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0 M2 13a4.5 4 0 0 1 9 0 M11.5 3a2.3 2.3 0 0 1 0 4.4 M12 9.5q2.25 1 2.25 3.5',
  checks: 'M14 8a6 6 0 1 1-12 0 6 6 0 1 1 12 0 M5.5 8l1.8 2 3.5-4',
  changes: 'M2 5h5m-2.5-2.5v5M9 11h5M12 2 4 14',
  plan: 'M2 3.5h1m3 0h8M2 8h1m3 0h8M2 12.5h1m3 0h8',
  review: 'M11 7a4.5 4.5 0 1 1-9 0 4.5 4.5 0 1 1 9 0 M10 10l4 4 M4.5 7l1.5 1.5 2.5-3',
  evidence: 'M8 1.5 13.5 4v4q0 4-5.5 6.5Q2.5 12 2.5 8V4z M5.5 8l1.5 1.5 3.5-3.5',
  limitations: 'M8 2l6.5 11.5h-13z M8 6.5v2.8m0 1.8v.1',
  report: 'M3 1.5h6.5l3.5 3.6v9.4H3z M9 2v3.5h3.5 M5.5 8.5h5m-5 2.5h3',
  activity: 'M1 8h3l2.5-6 3 12L12 8h3',
  output: 'M2.5 4 6 8l-3.5 4M8 12h5.5',
  usage: 'M3 13v-3m5 3V6m5 7V2',
  info: 'M14 8a6 6 0 1 1-12 0 6 6 0 1 1 12 0 M8 7.5v3.5m0-6v.2',
};
const DEFAULTS = Object.keys(ICONS);

// Layout is shared. Only disclosure choices are specific to the selected run.
// Store names and booleans, never the task, paths or model output.
export function RunModules({ run, items }) {
  const key = 'scranton.details.open.' + run;
  const [opened, setOpened] = useState(() => readPrefs(key));
  const layout = useModuleLayout(LAYOUT, DEFAULTS, items);
  const { ordered, editing, move, list } = layout;
  if (!items.length) return null;
  const update = patch => {
    const next = { ...opened, ...patch };
    setOpened(next);
    savePrefs(key, next);
  };
  const expanded = item => typeof opened[item.name] === 'boolean' ? opened[item.name] : Boolean(item.initial);
  const all = items.every(expanded);
  return (
    <section className="pv-modules" aria-label="Run modules">
      <ModuleTools layout={layout} heading="Modules" all={all}
        toggleAll={() => update(Object.fromEntries(items.map(m => [m.name, !all])))} />
      {editing && <Arrange items={ordered} move={move} />}
      <section className="pv-layout" data-layout={list ? 'list' : 'grid'} hidden={editing}>
        {ordered.map(item => (
          <details className="pv-disclosure" key={item.name} data-module={item.name} data-section={item.name}
            id={item.name === 'activity' ? 'pv-side' : undefined} open={expanded(item)}
            onToggle={e => {
              if (e.target === e.currentTarget && e.currentTarget.open !== expanded(item)) update({ [item.name]: e.currentTarget.open });
            }}>
            <summary id={'pv-h-' + item.name} data-heading="true">
              <Glyph path={ICONS[item.name]} />
              <strong>{item.title}</strong>
              {item.note && <small title={item.note}>{item.note}</small>}
            </summary>
            <VStack gap={2} className="pv-contents">{item.content}</VStack>
          </details>
        ))}
      </section>
    </section>
  );
}

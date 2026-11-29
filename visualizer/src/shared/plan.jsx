// The plan in the islands: the list the Plan side panel shows, and its brief in the planner's message of the Chat
// view (public/js/plan.js parses it).
export function PlanBrief({ items, unit = 'milestone' }) {
  return (
    <div className="plan-brief">
      <p className="plan-brief-head">{`Plan · ${items.length} ${unit}${items.length === 1 ? '' : 's'}`}</p>
      <ol className="plan-brief-list">
        {items.map((m) => <li key={m.id} className="plan-brief-item"><span className="plan-id">{m.id}</span><span className="plan-brief-title">{m.title}</span></li>)}
      </ol>
    </div>
  );
}

// heading: the tag of a milestone's title ('h3' in a panel of its own, 'p' inside a message)
export function Plan({ items, heading: H = 'h3' }) {
  return (
    <ol className="plan">
      {items.map((m) => {
        const after = m.dependsOn?.length ? `After ${m.dependsOn.join(', ')}` : m.note ?? '';
        return (
          <li key={m.id} className="plan-item" data-column={m.column || undefined}>
            <div className="plan-head"><span className="plan-id">{m.id}</span><H className="plan-title">{m.title}</H>{m.state && <span className="plan-state">{m.state}</span>}</div>
            {m.description && <p className="plan-desc">{m.description}</p>}
            {m.criteria.length > 0 && <><p className="plan-sub">Acceptance criteria</p><ul className="plan-criteria" aria-label="Acceptance criteria">{m.criteria.map((c) => <li key={c}>{c}</li>)}</ul></>}
            {after && <p className="plan-note">{after}</p>}
          </li>
        );
      })}
    </ol>
  );
}

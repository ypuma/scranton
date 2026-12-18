// Chat only shows the brief. The inspector renders the full plan in side/plan.jsx.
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

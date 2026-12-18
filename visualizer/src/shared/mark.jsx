// Three folded leaves. Inherits the text colour in both the welcome and transcript views.
export function Mark({ size = 20 }) {
  return (
    <svg className="scranton-mark" width={size} height={size} viewBox="0 0 32 32" fill="currentColor" aria-hidden="true">
      <path d="M3 11 11 3h18l-8 8H3Z" />
      <path d="M3 11h10l16 10H19L3 11Z" opacity=".62" />
      <path d="M3 29l8-8h18l-8 8H3Z" />
    </svg>
  );
}

import { IconButton } from '@astryxdesign/core/IconButton';
import { useRef } from 'react';
import { Glyph } from './module-layout.jsx';

export function FilterField({ label, value, onChange, id, children, onKeyDown, placeholder = label }) {
  const box = useRef(null);
  const clear = () => { onChange(''); box.current?.focus(); };
  return (
    <section role="search" className="filter-field" aria-label={label}>
      <Glyph path="M11 6.7a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0ZM10 10l4 4" />
      <input id={id} type="search" ref={box} autoComplete="off" autoCapitalize="off" spellCheck={false}
        aria-label={label} placeholder={placeholder} value={value}
        onChange={event => onChange(event.target.value)} onKeyDown={event => {
          if (event.key === 'Escape' && value) { event.preventDefault(); event.stopPropagation(); clear(); }
          else onKeyDown?.(event);
        }} />
      {children}
      {value && <IconButton label="Clear filter" size="sm" variant="ghost" onClick={clear}
        icon={<Glyph path="M4 4l8 8m0-8-8 8" />} />}
    </section>
  );
}

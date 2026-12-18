import { layoutStore } from '/js/layout-store.js';
import { useLayoutEffect, useRef, useState } from 'react';

import { PANELS } from '/js/layout-data.js';

// Clamping on a narrow window does not overwrite the preferred width.
export function PanelDivider({ panel }) {
  const { target, min, initial, max, fraction } = PANELS[panel];
  const direction = panel === 'projects' ? 1 : -1;
  const key = 'scranton.width.' + panel;
  const variable = panel === 'run' ? '--rail-w' : '--' + target + '-width';
  const limit = () => Math.min(max, Math.max(min, Math.floor(window.innerWidth * fraction)));
  const [cap, setCap] = useState(limit);
  const [size, setSize] = useState(() => {
    const px = Number(layoutStore.get(key));
    if (Number.isInteger(px) && px >= min && px <= max) return px;
    return initial;
  });
  const drag = useRef(null);
  const width = Math.min(size, cap);
  useLayoutEffect(() => {
    const resize = () => setCap(limit());
    window.addEventListener('resize', resize);
    return () => {
      window.removeEventListener('resize', resize);
      document.body.style.removeProperty(variable);
    };
  }, [panel]);
  useLayoutEffect(() => {
    document.body.style.setProperty(variable, width + 'px');
  }, [width, variable]);

  const adjust = (px, save) => {
    const value = Math.max(min, Math.min(cap, Math.round(px)));
    setSize(value);
    if (save) layoutStore.set(key, String(value));
  };
  const keys = (e) => {
    const step = direction * (e.shiftKey ? 40 : 10);
    const next = { ArrowLeft: width - step, ArrowRight: width + step, Home: min, End: cap, Enter: initial };
    if (!Object.hasOwn(next, e.key)) return;
    e.preventDefault();
    adjust(next[e.key], true);
  };
  const start = (e) => {
    if (e.button !== 0 || !e.isPrimary) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, width };
  };
  const move = (e) => {
    if (!drag.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const finish = e.type === 'pointerup';
    adjust(drag.current.width + (e.clientX - drag.current.x) * direction, finish);
    if (finish) drag.current = null;
  };
  return (
    <hr className="panel-divider" data-panel={panel} tabIndex={0} role="separator" aria-orientation="vertical"
      aria-controls={target} aria-label={'Resize ' + panel} aria-valuemin={min} aria-valuenow={width} aria-valuemax={cap}
      aria-valuetext={width + ' pixels'} title="Drag to resize · Double-click to reset" onKeyDown={keys}
      onPointerDown={start} onPointerMove={move} onPointerUp={move} onLostPointerCapture={() => { drag.current = null; }}
      onDoubleClick={() => adjust(initial, true)} />
  );
}

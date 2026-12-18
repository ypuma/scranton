import { useEffect, useRef, useState } from 'react';
import { Drawer, DrawerHeader } from '@astryxdesign/core/Drawer';
import { Layout, LayoutContent, LayoutFooter } from '@astryxdesign/core/Layout';
import { HStack } from '@astryxdesign/core/HStack';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { Glyph } from './module-layout.jsx';

import { focusField, revealField } from './focus.js';

export { focusField };

function SectionIndex({ sections, label, open }) {
  const [picked, setPicked] = useState(null);
  const frame = useRef(null);
  useEffect(() => {
    if (!open) setPicked(null);
    return () => cancelAnimationFrame(frame.current);
  }, [open]);
  function visit(id, reveal) {
    reveal?.();
    setPicked(id);
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      const node = document.getElementById(id);
      if (!node) return;
      revealField(node);
      const anchor = node.matches('details') ? node.querySelector('summary')
        : node.matches('input,textarea,button,select,[tabindex]') ? node : node.querySelector('button');
      anchor?.focus({ preventScroll: true });
      node.scrollIntoView?.({ block: 'start', inline: 'nearest' });
    });
  }
  return (
    <nav className="sheet-index" aria-label={label + ' sections'}>
      {sections.map(([id, name, reveal]) => (
        <button key={id} type="button" aria-controls={id} aria-current={picked === id ? 'location' : undefined}
          onClick={() => visit(id, reveal)}>{name}</button>
      ))}
    </nav>
  );
}

// Keep the header and actions fixed. The same form contains every section,
// including the collapsed fields and a visible error beside its submit button.
export function DrawerShell({ id, label, title, icon, open, onClose, onEscape, width = 620, purpose, sections = [], form, children, footer }) {
  const change = value => { if (!value) onClose(); };
  const frame = (
    <Layout
      header={(
        <VStack gap={0} className="sheet-head">
          <DrawerHeader onOpenChange={change} title={(
            <HStack gap={2} vAlign="center" className="sheet-title">
              {icon && <Glyph path={icon} />}
              <Text weight="semibold">{title ?? label}</Text>
            </HStack>
          )} />
          {sections.length > 1 && <SectionIndex label={label} sections={sections} open={open} />}
        </VStack>
      )}
      content={<LayoutContent padding={4}><VStack className="sheet-body" gap={3}>{children}</VStack></LayoutContent>}
      footer={footer && <LayoutFooter hasDivider padding={3}>{footer}</LayoutFooter>}
    />
  );
  return (
    <Drawer id={id} label={label} isOpen={open} onOpenChange={onEscape ? value => { if (!value) onEscape(); } : change} purpose={purpose} width={width} padding={0} className="workspace-sheet">
      {form ? <form {...form}>{frame}</form> : frame}
    </Drawer>
  );
}

export function SheetSection({ id, title, titleId, children, ...rest }) {
  return (
    <VStack as="section" id={id} className="sheet-section" gap={3} tabIndex={-1} aria-label={title} {...rest}>
      <h3 id={titleId}>{title}</h3>
      {children}
    </VStack>
  );
}

export function Disclosure({ id, title, summary, children, ...rest }) {
  return (
    <details className="sheet-fold" id={id} {...rest}>
      <summary>
        <Glyph path="M6 3.5 10.5 8 6 12.5" />
        <strong>{title}</strong>
        {summary && <small>{summary}</small>}
      </summary>
      <VStack className="sheet-contents" gap={3}>{children}</VStack>
    </details>
  );
}

import { useLayoutEffect, useRef } from 'react';
import { Text } from '@astryxdesign/core/Text';
import { bindDictation } from '/js/dictation.js';

// Switching a recipient may leave the exact same textarea mounted.
export function Dictation({ target, owner, recipient }) {
  const ref = useRef(null);
  useLayoutEffect(() => bindDictation(ref.current), [target, owner, recipient]);
  return <Text ref={ref} className="dictate" data-dictate={target} hidden />;
}

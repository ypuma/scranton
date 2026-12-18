import { useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { HStack } from '@astryxdesign/core/HStack';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { FilterField } from '../shared/filter-field.jsx';

export function ProviderModels({ p, store }) {
  const [query, setQuery] = useState('');
  const search = query.trim().toLowerCase();
  const shown = p.discovered.filter(m => m.id.toLowerCase().includes(search));
  const checked = new Set(p.checked);
  const all = shown.every(m => checked.has(m.id));

  function toggle() {
    if (!search) return store.toggleAll();
    const next = new Set(checked);
    for (const model of shown) {
      if (all) next.delete(model.id);
      else next.add(model.id);
    }
    store.setChecked([...next]);
  }

  return (
    <VStack gap={2} as="fieldset" id="provider-models" aria-label="Models the agents may use">
      <HStack className="sheet-list-bar" gap={2} wrap="wrap" vAlign="center">
        <FilterField id="model-filter" label="Filter models" value={query} onChange={setQuery} />
        <Button id="provider-all" size="sm" label={(all ? 'Clear ' : 'Select ') + (search ? 'matches' : 'all')}
          isDisabled={p.disabled || !shown.length} onClick={toggle} />
      </HStack>
      <VStack gap={2} as="ul" id="provider-model-list">
        {shown.map(m => (
          <li key={m.id}>
            <CheckboxInput label={m.id} description={m.contextWindow ? m.contextWindow.toLocaleString('en-US') + ' context tokens' : undefined}
              value={checked.has(m.id)} isDisabled={p.disabled} htmlName="provider-model"
              onChange={on => store.setChecked(on ? [...p.checked, m.id] : p.checked.filter(x => x !== m.id))} />
          </li>
        ))}
      </VStack>
      {shown.length === 0 && <Text type="supporting" role="status">No models match this filter.</Text>}
    </VStack>
  );
}

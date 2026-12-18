import { useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Code } from '@astryxdesign/core/Code';
import { HStack } from '@astryxdesign/core/HStack';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VStack } from '@astryxdesign/core/VStack';
import { serverDefinition } from '/js/mcp-store.js';
import { useStore } from '../use-store.js';

function ServerForm({ store, busy, close }) {
  const [type, setType] = useState('http');
  const [name, setName] = useState('');
  const [target, setTarget] = useState('');
  const [extra, setExtra] = useState('');
  const [error, setError] = useState('');
  function changeType(next) {
    setType(next);
    setTarget('');
    setExtra('');
    setError('');
  }
  async function save() {
    setError('');
    try {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(name.trim())) throw new Error('Use a short name with letters, digits, dots, dashes or underscores.');
      if (await store.add(name.trim(), serverDefinition(type, target, extra))) close();
    } catch (cause) { setError(cause.message); }
  }
  const http = type === 'http';
  return (
    <VStack gap={2} id="mcp-new">
      <SegmentedControl label="Server type" size="sm" isDisabled={busy} value={type} onChange={changeType}>
        <SegmentedControlItem value="http" label="HTTP" />
        <SegmentedControlItem value="stdio" label="Local" />
        <SegmentedControlItem value="json" label="JSON" />
      </SegmentedControl>
      <TextInput id="mcp-name" label="Server name" value={name} onChange={setName} isDisabled={busy}
        autoComplete="off" placeholder="ledger" />
      {type === 'json' ? (
        <TextArea id="mcp-target" label="Server definition" isDisabled={busy} value={target} onChange={setTarget}
          description="Paste one server object. Use environment variables for secrets." hasSpellCheck={false} rows={4}
          placeholder={'{"command":"node","args":["/path/to/server.js"]}'} />
      ) : (
        <>
          <TextInput id="mcp-target" label={http ? 'Server URL' : 'Executable'} value={target} isDisabled={busy} onChange={setTarget}
            autoComplete="off" placeholder={http ? 'https://example.com/mcp' : '/path/to/server'} />
          <TextInput id="mcp-extra" label={http ? 'Bearer token variable' : 'Arguments'} value={extra} isOptional
            isDisabled={busy} onChange={setExtra} autoComplete="off" placeholder={http ? 'LEDGER_TOKEN' : '["--stdio"]'}
            description={http ? 'Use the variable name from your Scranton .env file.' : 'Enter a JSON array. Local programs run with your account outside the sandbox.'} />
        </>
      )}
      {error && <Text type="supporting" role="alert">{error}</Text>}
      <HStack gap={2}>
        <Button size="sm" id="mcp-save" label="Save server" variant="primary" isDisabled={busy || !target.trim() || !name.trim()} onClick={save} />
        <Button size="sm" label="Cancel" isDisabled={busy} onClick={close} />
      </HStack>
    </VStack>
  );
}

export function McpSection({ store }) {
  const s = useStore(store);
  const [adding, setAdding] = useState(false);
  const busy = Boolean(s.busy);
  return (
    <VStack gap={3} id="mcp-settings">
      <Text type="supporting" display="block">
        The Assistant and Team Developer can combine MCP calls in one script and send just the selected results to the model. Changes apply to the next run.
      </Text>
      {s.supported === false && <Text role="status">Code Mode needs a working JavaScript sandbox on this computer.</Text>}
      {s.servers.map(server => (
        <VStack key={server.name} gap={1} role="group" aria-label={server.name}>
          <HStack gap={2} wrap="wrap" vAlign="center">
            <Text weight="semibold">{server.name}</Text>
            <Text type="supporting">{server.type} · {!server.enabled ? 'Disabled' : server.autoApprove
              ? server.autoApprove + ' auto-approved' : 'Ask every time'}</Text>
          </HStack>
          {server.issue && <Text type="supporting" role="status">{server.issue}. Update your personal .env and restart Scranton.</Text>}
          <HStack gap={1} wrap="wrap">
            {server.enabled && !server.issue && <Button size="sm" label={s.busy?.action === 'test' && s.busy.name === server.name ? 'Checking…' : 'Check tools'}
              isDisabled={busy || !s.supported} onClick={() => store.manage('test', server.name)} />}
            <Button size="sm" label={server.enabled ? 'Disable' : 'Enable'} isDisabled={busy}
              onClick={() => store.manage(server.enabled ? 'disable' : 'enable', server.name)} />
            <Button size="sm" variant="ghost" label="Remove" isDisabled={busy} onClick={() => store.manage('remove', server.name)} />
          </HStack>
          {s.check?.name === server.name && (
            <VStack gap={1} role="status">
              {s.check.errors.map((error, i) => <Text key={i} type="supporting">{error}</Text>)}
              <Text type="supporting">{s.check.tools.length} {s.check.tools.length === 1 ? 'tool' : 'tools'} available</Text>
              {s.check.tools.slice(0, 10).map(tool => <Code key={tool}>{tool}</Code>)}
              {s.check.tools.length > 10 && <Text type="supporting">Ask Code Mode for the full list.</Text>}
            </VStack>
          )}
        </VStack>
      ))}
      {s.error && <Text role="alert" type="supporting">{s.error}</Text>}
      {adding ? <ServerForm store={store} busy={busy} close={() => setAdding(false)} /> : (
        <HStack gap={2} wrap="wrap" vAlign="center">
          <Button size="sm" variant="primary" id="mcp-add" label="Add server" isDisabled={busy || s.supported === false} onClick={() => setAdding(true)} />
          <Button size="sm" variant="ghost" label={s.busy?.action === 'list' ? 'Refreshing…' : 'Refresh'} isDisabled={busy} onClick={store.refresh} />
          {!s.servers.length && !busy && !s.error && <Text type="supporting">No servers configured</Text>}
        </HStack>
      )}
    </VStack>
  );
}

import { textContent } from './stream.js';

// Only the wire projection changes. Checkpoints, approvals and signatures keep
// their original identities. Preserve the prefix when more turns are appended.
export function* portableHistory(messages, model) {
  const used = new Set(), pending = new Map();
  let serial = 0;
  for (const message of messages) {
    if (message.role === 'toolResult') {
      const match = pending.get(message.toolCallId);
      const id = match?.ids[match.next++];
      yield id && id !== message.toolCallId ? { ...message, toolCallId: id } : message;
      continue;
    }
    pending.clear();
    if (message.role !== 'assistant') { yield message; continue; }
    const foreign = message.provider !== model.provider;
    const content = message.content.map(block => {
      if (block.type !== 'toolCall') return block;
      let id = block.id;
      // Use a conservative portable alphabet for foreign identifiers. A native
      // provider's own IDs need no format conversion.
      if (!id || used.has(id) || (foreign && !/^[A-Za-z0-9_-]{1,40}$/.test(id))) {
        do { id = 'call_scranton_' + ++serial; } while (used.has(id));
      }
      used.add(id);
      if (!pending.has(block.id)) pending.set(block.id, { ids: [], next: 0 });
      pending.get(block.id).ids.push(id);
      return id === block.id ? block : { ...block, id };
    });
    yield { ...message, content };
  }
}

// The OpenAI tool-output shapes have no native error flag.
export const toolOutput = message => (message.isError ? '[tool error] ' : '') + textContent(message.content);

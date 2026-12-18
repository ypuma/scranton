import { prepareTool, toolPolicy, ORCHESTRATION_TOOLS } from './schema.js';
import { read, write, edit } from './files.js';
import { grep, find, ls } from './search.js';
import { shell } from './process.js';
import { resolveToolPath } from './path.js';
import { resolveBinaries } from './binaries.js';

export { toolDefinitions, ORCHESTRATION_TOOLS } from './schema.js';

export async function runTool(name, args, ctx = {}) {
  const idempotency = toolPolicy(name);
  try {
    args = prepareTool(name, args, ctx.allow);
    if (ctx.signal?.aborted) throw new Error('Operation aborted');
    resolveToolPath(ctx.root);
    if ((name === 'grep' || name === 'find') && ctx.binaries === undefined) ctx = { ...ctx, binaries: resolveBinaries(ctx.env) };
    let result;
    if (name === 'codemode') throw new Error('Code Mode requires a managed agent workflow');
    if (name === 'request_access') {
      if (typeof ctx.requestAccess !== 'function') throw Error('Access requests are unavailable');
      result = await ctx.requestAccess(args);
    } else if (name === 'bash' || name === 'powershell') result = await shell(name, args, ctx);
    else if (name === 'agent_chat') {
      if (typeof ctx.chat !== 'function') throw new Error('Agent chat is unavailable');
      const ack = await ctx.chat({ to: args.to, text: args.text });
      result = { content: JSON.stringify(ack), isError: ack?.ok === false, details: { ack } };
      if (typeof result.content !== 'string') throw new Error('Agent chat returned no acknowledgement');
    } else if (ORCHESTRATION_TOOLS.includes(name)) {
      if (typeof ctx.orchestrate !== 'function') throw new Error('Orchestration tools are only available to the lead-mode orchestrator');
      const output = await ctx.orchestrate(name, args);
      result = { content: typeof output?.content === 'string' ? output.content : JSON.stringify(output ?? null), isError: output?.isError === true };
    } else result = await ({ read, write, edit, grep, find, ls })[name](args, ctx);
    return { content: result.content, isError: result.isError ?? false, details: { ...result.details, idempotency } };
  } catch (error) {
    return { content: error?.message ?? String(error), isError: true, details: { idempotency } };
  }
}

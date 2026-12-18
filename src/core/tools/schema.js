import { codeDescription, codeOptions } from '../code-mode/options.js';

const string = (extra = {}) => ({ type: 'string', ...extra });
const integer = (minimum = 1) => ({ type: 'integer', minimum });
const object = (properties, required = []) => ({ type: 'object', additionalProperties: false, properties, required });
const file = string({ minLength: 1 });
const range = { path: file, limit: integer() };
// Models often send "" for "here"; listing tools treat it like an omitted path.
const listing = { path: string({ description: 'Directory or file to search; empty or omitted means the working directory.' }), limit: integer() };
const shell = object({ command: string({ minLength: 1 }), timeout: { type: 'number', exclusiveMinimum: 0, description: 'Seconds, not milliseconds (default 120, at most 1800).' }, cwd: string({ description: 'Relative to the working directory; empty or omitted means the working directory.' }) }, ['command']);
const replacement = object({ oldText: string({ description: 'Exact current text, with real line breaks (not \\n escapes); must occur once.' }), newText: string() }, ['oldText', 'newText']);
const definitions = [
  ['codemode', codeDescription, object({
    code: string({ minLength: 1, maxLength: 65536, description: 'Async JavaScript body, no Markdown fences.' }),
    timeout_ms: { ...integer(100), maximum: 300000 }, max_output_tokens: { ...integer(), maximum: 16000 },
  }, ['code'])],
  ['request_access', 'Request run-wide access to an absolute outside path (or ~/path). Scranton verifies human orders and asks for approval when needed. Outside writes are not covered by undo.', object({ path: file, mode: string({ enum: ['read', 'write'] }), reason: string({ minLength: 1 }) }, ['path', 'mode', 'reason'])],
  ['read', 'Read text by line. offset starts at 1. For a very long line use byteOffset from the continuation notice. Images and binary files are unsupported.', object({
    ...range, offset: integer(),
    byteOffset: { ...integer(0), description: 'Read one line starting at this zero-based UTF-8 byte position within the line. Mid-character starts round down.' },
    byteLimit: { ...integer(), description: 'Optional byte cap with byteOffset. The tool limit still applies.' },
  }, ['path'])],
  ['write', 'Create or replace a file atomically, creating missing directories. Read all pages of an existing file in earlier turns or use an exact edit to preserve unseen text.', object({
    path: file, content: string(), replaceUnread: { type: 'boolean', description: 'Set true only when intentionally replacing unread content. This cannot override a changed revision.' },
  }, ['path', 'content'])],
  ['edit', 'Replace exact, unique, non-overlapping text in the original file. Batch disjoint changes in edits.', object({ path: file, edits: { type: 'array', items: replacement } }, ['path', 'edits'])],
  ['grep', 'Search file contents, respecting .gitignore. Native fallback uses JavaScript regex, not Rust regex (no POSIX classes or inline flags; JS lookaround/backreferences are supported).', object({ ...listing, pattern: string(), glob: string(), ignoreCase: { type: 'boolean' }, literal: { type: 'boolean' }, context: integer(0) }, ['pattern'])],
  ['find', 'Find paths by glob, respecting .gitignore. Supports **, *, ?, character classes and brace alternatives.', object({ ...listing, pattern: string() }, ['pattern'])],
  ['ls', 'List directory entries, sorted case-insensitively; directories end in /.', object(listing)],
  ['bash', 'Execute a bash command. Output keeps the tail; timeout defaults to 120 seconds.', shell],
  ['powershell', 'Execute a PowerShell command. Output keeps the tail; timeout defaults to 120 seconds.', shell],
  ['agent_chat', 'Send text to an exact agent instance ID. ACK means queue acceptance, not model consumption. Sender and run are assigned by the host. If delivery is unknown, do not resend automatically: the message may already be queued.', object({ to: string({ minLength: 1, maxLength: 200 }), text: string({ minLength: 1, maxLength: 16000 }) }, ['to', 'text'])],
  ['plan_set', 'Publish the milestone plan (first call) or revise it. Milestone IDs are m1..mN by position; at most 7. Started and finished milestones must be repeated unchanged at their position; pending ones may change, move or be removed. dependsOn omitted means the previous milestone, [] means independent.', object({ milestones: { type: 'array', items: object({ id: string(), title: string({ minLength: 1 }), description: string(), acceptanceCriteria: { type: 'array', items: string() }, dependsOn: { type: 'array', items: string() } }, ['title', 'description', 'acceptanceCriteria']) } }, ['milestones'])],
  ['delegate', 'Run 1-12 agent tasks at the same time and return one result per task after all have finished. agent "dwight" implements a milestone; a gate id checks the Developer\'s latest delivery of a milestone (omit milestone for a check of the integrated result). session "continue" resumes that agent\'s earlier conversation (default for dwight), "fresh" starts a new one (default for gates).', object({ tasks: { type: 'array', items: object({ agent: string({ minLength: 1 }), milestone: string(), message: string({ minLength: 1, maxLength: 16000 }), session: string({ enum: ['continue', 'fresh'] }) }, ['agent', 'message']) } }, ['tasks'])],
  ['milestone_finish', 'Close a milestone. "passed" integrates the Developer\'s latest delivery into the workspace and is refused until every required gate passed on it; "skipped" and "failed" need a reason.', object({ milestone: string({ minLength: 1 }), status: string({ enum: ['passed', 'skipped', 'failed'] }), reason: string() }, ['milestone', 'status'])],
  ['ask_human', 'Pause for a human decision and return it: feedback (with text), retry, skip or abort. Abort ends the run.', object({ question: string({ minLength: 1, maxLength: 4000 }), milestone: string() }, ['question'])],
  ['team_status', 'Return the plan, every milestone\'s state and every agent session with its context use.', object({})],
].map(([name, description, parameters]) => ({ name, description, parameters }));

/** Run-control tools of the lead-mode orchestrator; the host executes them. */
export const ORCHESTRATION_TOOLS = ['plan_set', 'delegate', 'milestone_finish', 'ask_human', 'team_status'];

export function toolDefinitions(allow = []) {
  return structuredClone(definitions.filter(({ name }) => allow.includes(name)));
}

// Only audited observers can be retried freely. New effects default to a durable marker.
export function toolPolicy(name) {
  if (name === 'codemode') return 'composite';
  if (['read', 'ls', 'grep', 'find'].includes(name)) return 'pure';
  return ['write', 'edit'].includes(name) ? 'guarded' : 'at-most-once';
}

// Some clients send milliseconds. Reject values that could be ambiguous.
export function shellTimeout(timeout = 120) {
  if (timeout <= 1800) return timeout;
  if (timeout >= 10000 && timeout <= 1800000) return timeout / 1000;
  throw new Error('arguments.timeout must be at most 1800 (seconds)');
}

/** Pure preflight shared by the human approval boundary and the executor. */
export function prepareTool(name, args, allow) {
  if (!Array.isArray(allow) || !allow.includes(name)) throw new Error(`Tool "${name}" is not allowed`);
  const definition = definitions.find(tool => tool.name === name);
  if (!definition) throw new Error(`Unknown tool: ${name}`);
  if (name === 'edit' && args && typeof args === 'object' && !Array.isArray(args) && !Object.hasOwn(args, 'edits') && Object.hasOwn(args, 'oldText') && Object.hasOwn(args, 'newText')) {
    const { oldText, newText, ...rest } = args;
    args = { ...rest, edits: [{ oldText, newText }] };
  }
  validate(definition.parameters, args);
  if (name === 'codemode') codeOptions(args);
  if (name === 'read') {
    if (args.byteLimit !== undefined && args.byteOffset === undefined) throw new Error('byteLimit requires byteOffset. Use byteOffset=0 to start at the beginning of a line.');
    if (args.byteOffset !== undefined && args.limit !== undefined && args.limit !== 1) throw new Error('byteOffset reads one line. Omit limit or use limit=1.');
  }
  if (name === 'bash' || name === 'powershell') {
    if (!args.command.trim()) throw new Error('arguments.command must contain non-whitespace text');
    shellTimeout(args.timeout);
  }
  if (name === 'edit') {
    if (!args.edits.length) throw new Error('Edit tool input is invalid. edits must contain at least one replacement.');
    const empty = args.edits.findIndex(edit => !edit.oldText);
    if (empty >= 0) throw new Error(`edits[${empty}].oldText must not be empty in ${args.path}.`);
  }
  if (name === 'agent_chat' && !args.text.trim()) throw new Error('arguments.text must contain non-whitespace text');
  return args;
}

export function validate(schema, value, at = 'arguments') {
  const fail = (message) => { throw new Error(`${at} ${message}`); };
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('must be an object');
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) fail(`is missing required property "${key}"`);
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(schema.properties, key)) {
        if (schema.additionalProperties === false) fail(`has unknown property "${key}"`);
      } else validate(schema.properties[key], value[key], `${at}.${key}`);
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) fail('must be an array');
    value.forEach((item, i) => validate(schema.items, item, `${at}[${i}]`));
  } else if (schema.type === 'integer' ? !Number.isSafeInteger(value) : schema.type === 'number' ? typeof value !== 'number' || !Number.isFinite(value) : typeof value !== schema.type) fail(`must be ${schema.type}`);
  if (typeof value === 'string' && !value.isWellFormed()) fail('must be valid Unicode');
  if (schema.enum && !schema.enum.includes(value)) fail(`must be one of ${schema.enum.join(', ')}`);
  if (schema.minimum !== undefined && value < schema.minimum) fail(`must be at least ${schema.minimum}`);
  if (schema.maximum !== undefined && value > schema.maximum) fail(`must be at most ${schema.maximum}`);
  if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) fail(`must be greater than ${schema.exclusiveMinimum}`);
  if (schema.minLength !== undefined && value.length < schema.minLength) fail(`length must be at least ${schema.minLength}`);
  if (schema.maxLength !== undefined && value.length > schema.maxLength) fail(`length must be at most ${schema.maxLength}`);
}

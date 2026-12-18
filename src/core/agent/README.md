# Durable agent runner

Entry point: `index.js`. `startAgent` is the orchestrator's default runner for CLI,
server and desktop runs; it uses Scranton's own LLM clients, tools and durable runtime.
The consumer and recovery protocol is documented in `.enma/agent-stream-contract.md`.

```js
const runner = startAgent({
  runtime, // optional; register/launch semantics are in the contract
  instanceId: 'dwight-m1', agentId: 'dwight', runId: 'run-1',
  invocationKey: 'm1/cycle-1/implement', // same key replays, new key invokes again
  sandbox, // optional object exposing Node-compatible spawn; or supply spawn directly
  cwd: workspace, hive, sessionId,
  agentConfig: { provider: 'openai', model: 'gpt-6.2-sol',
    tools: ['read', 'write', 'edit'], keywords: ['TASK_COMPLETE'] },
  systemPromptFile,
  onAssistantMessage, onLive, onTool, onToolEnd, onUsage, onMessage,
});
const outcome = await runner.done;
```

Exports: `startAgent`, `registerAgentWorkflow`, `agentWorkflowId`, `agentAppVersion`,
`approveToolCall`, `readAgentHistory`, `readAgentOutput`, `shutdownAgentRuntimes`,
`selectModel`, `AUTOMATIC_MODELS`, and `describeTool`.

Automatic uses the first signed-in account in Anthropic, OpenAI/ChatGPT, Gemini,
Antigravity, Vertex order. It selects the catalogue's explicit newest marker, not
lexical model ordering: Opus 5.5, GPT-6.2 Sol (user-pinned ChatGPT choice), Gemini 4
Argon, Gemini 3.8 Flash, Gemini 4 Argon respectively (2026-11-22). Selection is
offline; newer releases need a catalogue update and account access is not guaranteed.
ChatGPT OAuth uses a separate supported model snapshot; API keys retain the OpenAI
API catalogue. Custom providers still require explicit selection.

For deterministic tests inject `llm: createScriptedProvider(turns)` and a full `model`
descriptor. This avoids credential lookup. Inject credentials explicitly when testing
Automatic/custom-model selection. Injected runtimes and credentials remain caller-owned.

## Starting, attaching and recovering

Register all workflows before launching a runtime. `registerAgentWorkflow(runtime, defaults)`
provides process-local adapters for unattended recovery. An explicit injection takes
precedence over `options.dependencies` and registered defaults. Undefined values
keep the previous adapter. The first local caller owns the input and callbacks.
Later callers attach to its result. An explicit abort reaches the owner.
A second handle cannot reset or shorten the owner's timeout.

Use an explicit `invocationKey` or `workflowId` for retries across processes.
An unkeyed call gets a fresh UUID even when the previous process used the same
run and agent. The default pool is keyed by canonical Hive and executor. Hold
the run lease and close the pool with `shutdownAgentRuntimes()`. DBOS allows
one active runtime per process. Keep the workflow database and its at-most-once
marker directory together.

A versioned manifest records provider and spawn kinds, shared access, callback
names, and digests for a scripted scenario or an optional `executorPolicy`
string. The orchestrator includes the sandbox mode, isolation, network choice,
Docker image when applicable and worktree in that digest. The manifest contains
no callback implementations or credentials. The caller remains responsible for
its adapters. The runner can verify the kind and declared policy of an adapter.
It cannot prove two functions behave identically.

When required adapters are missing, recovery waits before the first operation.
Reattach the original key with the missing adapters. A mismatched attachment
reports `binding_incompatible` and leaves the job pending. Adding an observer or a
check inside a step is safe. Adding chat or orchestration, changing usage handling,
or inserting a budget checkpoint would change capabilities or replay order.
Completed results can be retrieved without reconstructing the adapters. A
different executor or code version requires explicit operator recovery.
The app version fingerprints the agent, tool and durable code, model adapters and
catalogues, native and Docker sandbox adapters, access checks and process
cleanup. It includes credential adapter code, diagnostic masking, keyword
and usage handling, and their shared utilities.
It does not fingerprint host executables, account contents or the OS.

## Provider retry policy

New workflow inputs use `retryPolicyVersion: 2`. A successful first call occupies the existing step. Each retry has its own checkpoint and preserves the same logical step in the output stream. A transient failure stores the chosen retry time, a short reason code and any reported usage. It carries no response content or tool arguments. A successful answer is the only one appended to history. An unfinished attempt can still be repeated if the process dies before its checkpoint.

A logical request makes at most five attempts. Wait at least the exponential backoff and the provider's valid HTTP `Retry-After` delay. Add up to 10% positive jitter, capped at one second, inside the checkpoint. Stop instead of retrying early when the delay exceeds the remaining agent deadline or the ten-minute total automatic wait allowance for this request. A prior usage report counts against the budget before the next attempt. An explicit pre-stream HTTP 429 with no usage does not itself produce a missing-usage event. A connection failure can still leave billing uncertain.

`node evidence/verify-provider-wait.mjs` kills two fixture processes during durable waits. It checks an active and an expired wait, preserved operations, attempt numbering, reported usage, visible output and a completed replay. Recovery needs the same binding, executor, app version and workflow ID. It does not resume a whole Team run.

## Code Mode for MCP

A resolved personal profile stays in process. Its fingerprint binds the agent
to the same server settings, credentials and grants on recovery. The model
gets one `codemode` definition. `../code-mode/workflow.js` checks each proposed
MCP operation, uses the existing approval channel and dispatches approved
groups in an at-most-once step. It checkpoints the next requests or the
selected final output and changed explicit store. It never restarts a lost
interpreter. Protocol, transport and discovery code lives in `../mcp/`.
See [configuration and recovery](../../../docs/guide/code-mode.md).

## Tool execution

No OS sandbox is implemented here; default spawn is direct. `options.spawn` or a bound
`options.sandbox.spawn` supplies the tools `ctx.spawn` seam. Explicit spawn takes priority.
Pi options and `execution` adapters are rejected, including on completed-workflow reattachment.
The orchestrator prepares the configured native/Docker executor and supplies its sandbox;
explicit trusted-host mode uses direct spawn. Usage/assistant and tool-end callbacks are
checkpointed; live deltas remain attempt-scoped. Cancellation can leave
agent_state at its last phase; terminal workflow status is authoritative. `kill('user')`
reports `interrupted`. `abort()` reports `aborted`.

New inputs use `loopPolicyVersion: 1`. The last permitted turn is for a
text report using that role's status keywords. The system prompt and tool
declarations stay stable. The closing instruction is appended to the request
only. A model that still proposes tools receives a skipped result for each
one in durable history. The workflow fails at its turn cap without executing
those tools or trusting a status written beside them.

The workflow validates the allowlist and arguments before requesting approval.
For gated writes and edits, new workflows check the path and record a fingerprint
of file metadata or absence before showing the prompt. If the role has ungated
read access, preflight rejects invalid edits and stale overwrites. It records
the expected before and after digests, then rechecks the approved revision
and verifies the actual bytes at execution. Otherwise the preflight reads no
file contents. A changed revision at preparation requires a new
decision. A touch or remount can cause a conservative conflict. Timestamps alone
cannot establish that the bytes are identical. Older workflow inputs keep the
earlier step order.

New Team workflows use `fileReviewVersion: 2`. To replace a nonempty file
with `write`, the agent needs every line of the current revision in earlier
turns, its own known replacement, or an explicit `replaceUnread: true`.
The flag is visible at approval. It cannot waive approval, path checks or a
stale revision. Creating a file or filling an empty one needs no prior read.
A confirmed absence guards against silently replacing a file created later.

Only the pages actually returned count. Results of calls proposed alongside
a write become available on the following turn. A missing page produces a
specific line and, when needed, a byte offset within that line.
The [reader](../tools/README.md#file-reading) credits a long line only after
all its bytes are present for the same revision. An exact, unique edit preserves unrelated
content. After a partial read it also resets coverage because line numbers
can change. If an editor saved a different revision before the exact edit,
the previous observation still protects against a stale replacement.

Observations rebuild from checkpointed results and pass into explicitly
continued sessions. A summary drops line coverage for omitted results
but keeps the digests for conflict checks. A retained exchange restores
only the exact read pages still present. A later mutation in that exchange
invalidates those pages. Legacy digests with
unknown coverage have the same conservative treatment on continuation.
Shell reads and other agents supply no evidence. The model sees no private
fingerprints or digests. The guard checks what was included in context.
It cannot prove understanding or constrain a permitted shell command.

`approval.js` owns the durable gate. The workflow, tool step and call ID
identify one request. Replay rebuilds the set of previously requested IDs
before the next wait, even if the message history was compacted. The UI
and CLI send the displayed step back. The first submitted decision wins.

`agent-control.js` validates the worker and confirms the stored answer.
Managed Team waits belong to one public lease revision. Standalone SDK
workflows can wait without a lease. An interrupted, replaced or stopping
worker cannot accept a new answer through the CLI or dashboard. The server
shares one ownership snapshot per listing and reads a new one per decision.
Stopping just after submission can still cancel a call.

SQLite can read the winning message even after consumption. New DBOS
workflows expose a small per-step receipt after validating the message.
The caller compares the effective access mode, including an explicit read
grant on a write request. Contradictory answers surface a conflict. An
unavailable receipt leaves the answer unconfirmed. Always inspect the tool
result before assuming an effect. The terminal checks the step and deadline
before resending after a transport failure. It offers the exact retry command
after six unsuccessful sends.

The shorter of the agent's remaining elapsed time and the approval window
determines the displayed deadline. A reply received after that deadline is
too late even after recovery. The dispatcher checks the agent deadline before
and after launch guards. In-process cancellation still interrupts live calls.

The dispatcher processes a response in order. A truncated assistant response
executes zero calls and gets one shorter retry. The retry adds a transient runtime
message and keeps the original system prompt. It does not enter saved history.
Each answered call has one result in history before completion observers run.
After a timeout, conflict or uncertain outcome only reads, searches and
listings may follow until the model has seen what happened. Later effects get a
"not executed" result. Denied, expired and invalid requests are separate outcomes.

After an ordinary failed edit or write, a later shell command in the same
response may still inspect the workspace. Its result tells the agent if
an earlier change failed. The callback's optional `staleAfter` counts such
targets and disqualifies this command as final verification. A successful
change on the same path clears that path's warning for later commands.

The workflow waits for synchronous and asynchronous budget checks. It checks
before each model request, before approval, again at tool launch and again
between preparing and applying a guarded edit. Failure of a check stops the
batch. A committed veto records "not executed" even on recovery. If a start
was announced, its matching end has reason `skipped`. A crash with only an
at-most-once marker still means the outcome is unknown.

`onToolEnd` receives the tool name, `isError` and `uncertain`. It can include a
reason, truncation flag and test summary. The second and third arguments are
the durable step and execution time in milliseconds. Approval wait and downtime
are excluded. For shell tools it also
receives a numeric `exitCode` when the executor has one. Denial before launch and
interruption can leave that field absent. A single consistent Node spec or TAP
summary supplies optional `tests` counts (total, passed, failed, cancelled, skipped
and todo). The callback omits command text and output.

For final goal QA only, the callback can also supply `testHashes` and
`failedTestHashes` for passing and failing Node test titles in spec or TAP
output. The verifier compares hashes in memory to `testName` and
`--expect-test`. The goal checkpoint keeps the cited title, match result and
optional [report diagnostic](../../../docs/EVENTS.md#goal-mode), omitting the
hashes and all uncited titles.

A later observed failure supersedes an earlier pass of that title. Clipping
prevents a positive match even if pass counts survive. Failures still visible
in the appendix can invalidate earlier passes. Spec output with suites cannot
distinguish a passing test from an empty suite. TAP supplies the type. The
verifier can ask for one narrower command and a typed report before its
verdict. The ordinary approval rules apply to each request. The host never
changes a command to force a reporter or reruns it on its own.

Final goal verification sets `numberShellRequests`. Its shell tool results in
model context and durable history start with `[shell #1]`, `[shell #2]` and so
on, including denials. New QA invocations can add a short diagnostic after
that prefix when the shell output cannot establish a test claim. Other tool
results and ordinary runs keep their format.

## Continuing a conversation

The result also reports `contextTokens` (tokens of the last model request),
`contextWindow` and `turns`. Before each model turn the compaction check includes
new results and steering since the last usage record. Summary requests preserve
the latest tool pairs and share the available space among large results. History
survives summary failure. There is no post-answer summary call. If the provider
rejects the request for context size, the runner can try one compacted main
request. Summary requests and reported usage on failed attempts count
toward the budget.

New inputs use `compactionPolicyVersion: 1`. The current assignment has
a share of the user-text budget even after long steering. A proactive
summary can retain the latest complete tool exchange, including later
steering in order. The replacement needs a smaller prefix and room for
the next growth interval (5% of the trigger or 512 estimated tokens,
whichever is larger). Pre-summary usage is removed from the copied
assistant message. The durable original is unchanged. If the provider
rejects this request for size, one retry uses the summary alone and
discards the restored coverage.

When the trigger is reached again, first check whether dropping just
the previously summarized exchange makes room. If so, preserve all
subsequent results without another model request. The replacement
updates only the affected file keys. Reads made since the summary
still count. A single exchange too large to keep in full falls back
to the summary and may require another read.

An empty, incomplete or tool-using summary can get one text-only retry
after the main request actually overflows. A full window at an output
cutoff can also trigger recovery. No fallback reissues a failed provider
request or a vetoed step. The final reporting turn first tries its
original evidence. After a successful summary, only growth beyond the
new prompt advances the next proactive threshold. A hard rejection can
still trigger recovery. Earlier inputs retain their original sequence.

To continue a session, create a fresh `fileReads = new Map()` and read the earlier
`messages = await readAgentHistory(client, id, { forContinuation: true, fileReads })`.
Append a new user message and pass both `messages` and `fileReads` with the same
`sessionId`. Lead mode (`src/core/lead.js`) does this for delegated agents, and passes
`onOrchestrate(name, args)`, which executes the orchestration tools (`plan_set`, `delegate`,
`milestone_finish`, `ask_human`, `team_status`) on the host. That callback must not run its
work in the calling step's async context: a child workflow started there counts as nested and
is refused. `createCommandQueue` in `lead.js` shows the hand-off.

Continuation pairs receipts by position within each assistant turn. If cancellation
preempted a result write, known unstarted calls are marked as such. Otherwise the
runner reports an unknown outcome and asks for inspection. The raw history reader
still returns only what was durably recorded.

## Workflow identity and hive scope

`agentHiveScopePrefix(hiveDir)` is the shared server/runner helper. It returns
`scr:single/hive-<SHA-256>/`, hashing the canonical absolute hive path (existing
ancestors resolved through realpath, including junctions). Windows paths are
lowercased before hashing. Missing path suffixes are resolved lexically, so creating
a hive later does not change its identity. Moving a hive, or retargeting a junction,
changes its scope; preserve its path for replay. The full digest avoids unnecessary
collision risk in a shared database.

`agentWorkflowId({hiveDir, ...})` appends URI-encoded run/instance/invocation
components to that prefix. `hive.dir` is also accepted. When **both** projectId and
chatId are supplied, their URI-encoded components take precedence, unchanged.
`startAgent` always supplies a hive path, falling back to `<cwd>/hive`.
The pure helper without a hive path retains its legacy `single/hive` defaults.
The same path and explicit invocation key attach to the same workflow/session on
SQLite or shared DBOS; storage backend never enters identity.

Compatibility decision (pre-release): no automatic lookup or migration of ambiguous
`scr:single/hive/...` records. Such IDs cannot be assigned safely to one hive in a
shared database. Existing records are not deleted: durable read APIs and explicit
`startAgent({workflowId: oldId, ...})` reattachment still work, subject to the existing
app-version recovery policy. HTTP routes intentionally hide unscoped old IDs on
**both** backends. No released own-runtime persisted-data migration is required;
operators with development records must use explicit IDs for old reattachment, not
expect an implicit invocation-key lookup to find them. Explicit project/chat IDs
remain visible only in that exact registry scope.

## Scripted test/demo runner

This is **test/demo-only**, not a provider selection or production fallback. It never activates
from the environment unless both `SCRANTON_FAKE_MODE=1` and a nonempty
`SCRANTON_FAKE_SCENARIO` are set. A scenario variable alone never selects a fake model. No `FAKE_PI_*` aliases are read.
In-process callers can use `startAgent({ ...options, scripted: 'happy' })` or an options object:

```js
scripted: { scenario: 'flaky', delayMs: 10, fail: 'stoperror', failRole: 'angela', log: logFile }
```

Scripted invocations need no credentials or model injection. They use per-invocation
`createScriptedProvider` turns through the normal durable agent loop, with fixed token usage
(800 input / 120 output per successful turn), streamed thinking/text, real allowlisted
`ls`/`read`/`write` tools and a simulated shell spawn returning passing test output. Explicit
caller spawn/sandbox adapters take precedence over the simulated spawn. No actual shell
commands are executed by the default scripted adapter. Generated Todo sources are executable;
tests independently run their real node:test suite. Tool allowlists are never widened.

| Old fake-pi variable | New variable | In-process option / behavior |
|---|---|---|
| `FAKE_PI_SCENARIO` | `SCRANTON_FAKE_SCENARIO` | `scenario`: happy, flaky, breaker, blocked, question (also changes_once/security_issues gates) |
| `FAKE_PI_DELAY_MS` | `SCRANTON_FAKE_DELAY_MS` | `delayMs`, delay before each provider turn |
| `FAKE_PI_<ROLE>_DELAY_MS` | `SCRANTON_FAKE_<ROLE>_DELAY_MS` | `<role>DelayMs`, overrides global delay |
| `FAKE_PI_LOG` | `SCRANTON_FAKE_LOG` | `log`, append JSONL invocation receipt |
| `FAKE_PI_FAIL` | `SCRANTON_FAKE_FAIL` | `fail`: exit1, hang, stoperror, nomessage |
| `FAKE_PI_FAIL_ROLE` | `SCRANTON_FAKE_FAIL_ROLE` | `failRole`, restrict failure to role |
| `FAKE_PI_PLAN` | `SCRANTON_FAKE_PLAN` | `plan: 'invalid'`, missing usable plan JSON |
| `FAKE_PI_KEYWORD` | `SCRANTON_FAKE_KEYWORD` | `keyword`, override final keyword only with matching `keywordRole` |
| `FAKE_PI_KEYWORD_ROLE` | `SCRANTON_FAKE_KEYWORD_ROLE` | `keywordRole`, restrict override to role |
| `FAKE_PI_MISSING_KEYWORD_ROLE` | `SCRANTON_FAKE_MISSING_KEYWORD_ROLE` | `missingKeywordRole`, omit final keyword |
| `FAKE_PI_LONG_TEXT` | `SCRANTON_FAKE_LONG_TEXT` | `longText: true` or env `1`, prepend 17000 characters |
| `FAKE_PI_REPORT_FAIL` | `SCRANTON_FAKE_REPORT_FAIL` | `reportFail`, failure mode or `missing`, only report_request |
| `FAKE_PI_EXPECT_PROMPT` | `SCRANTON_FAKE_EXPECT_PROMPT` | `expectPrompt`, assert resolved system prompt contains text |
| `FAKE_PI_DETERMINISTIC` | `SCRANTON_FAKE_DETERMINISTIC` | `deterministic`, accepted; scripted usage is always deterministic |

Scenario inputs come from the immutable inbox frontmatter (`kind`, `milestone`, `cycle`) with
runner metadata fallbacks. Flaky fails the QA Tester's (id `angela`) first m2 cycle; breaker keeps
failing m2 until human feedback; blocked stops the Developer (id `dwight`) at m2 until feedback;
question lets the Planner (id `michael`) answer directly in `SCRANTON_CONVERSATION=1` mode. Closing
reports and report-failure injection also require conversation mode; otherwise the Planner produces
a plan. Gates other than the QA Tester produce verdicts without tool calls. Code Reviewer, Security
Auditor and custom gate verdicts
use role keywords, including SCRANTON_PASS_KEYWORD / SCRANTON_FAIL_KEYWORD overrides.

Failures reproduce runner outcomes, not an obsolete Pi process/protocol: `exit1` -> `exit`,
`stoperror` -> `stop_reason`, `nomessage` -> `no_message`, `hang` waits for cancellation/timeout.
Injected failure kinds are encoded in a stable error name as well as `agentFailure`,
so durable error serialization (name/message only) preserves classification on replay.
RPC wire-malformation fixtures are not emulated; the own runner has no Pi RPC transport.
The JSONL log replaces argv inspection with `{role,cwd,milestone,cycle,kind,scenario,instanceId,
runId,agentConfig,message,messages,systemPrompt,systemPromptFile,scranton}`. Only non-secret
execution identity/role SCRANTON fields enter `scranton`, not the entire environment.

For child-process CLI/server tests, set both fake-mode environment variables on the child.
`test/core/helpers.js` provides `scriptedConfig`; `fakeConfig` delegates to it, and `runFake`
uses the own runtime. Scripted providers are not stored in workflow inputs:
recovery must register equivalent provider defaults before launch, as with injected LLMs.

## Consumer corrections

The runner adds the status-keyword instruction to supplied messages as well as
mailbox input, without duplicating it when already present. Canonical initial
history receives it in the first textual user message (or a prepended user turn).
Cancelled outcomes retain input/output/cost accumulated from completed LLM requests,
including replayed checkpoints and compaction, rather than returning null usage.
Incomplete/failed-attempt provider billing is still outside this accounting contract.

## Verification

Run `node --test "test/core/agent/*.test.js"`. Fixtures stay in `.scratch/agent-tests/`.

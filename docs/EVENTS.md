# Contract v1

The only interface between the orchestrator (`src/core`) and the UIs (`src/dashboard`, `src/server`, `visualizer/`).

Agent ids (canonical order): `michael` (Planner), `dwight` (Developer), `oscar` (Code Reviewer), `hank` (Security Auditor), `angela` (QA Tester). UIs show the names; event fields and file names carry only the ids.
Participants (`hive_write` from/to): the five agent ids plus `human`.

## hive/events.jsonl

- UTF-8 JSON Lines: one JSON object per line, LF-terminated, append-only while a run is active.
- At the start of every run the orchestrator moves the previous `events.jsonl` (and `state.json`) into
  `hive/runs/<previousRunId>/` and starts a fresh file, so `hive/events.jsonl` only ever holds the current
  or most recent run.
- Consumers MUST reset their view when they see a `run_started` whose runId differs from the run they show;
  MUST ignore an event whose seq is <= the last seq they applied for the same runId (the server replays
  the whole file on every (re)connect); MUST tolerate the file shrinking or being replaced (read again from
  offset 0); MUST skip lines that are not valid JSON (e.g. a partially written last line); MUST ignore
  unknown event types and unknown fields.

The Team server reads only complete LF-terminated records. For live questions, Goal usage and sidebar summaries, it keeps bounded collections of derived values and byte offsets. It checks file identity, size and timestamps and verifies both ends of a previous prefix before consuming appended data. An unchanged poll reads no journal body. This assumes one append-only writer under the run lease. Replacing a journal or changing its size or timestamps triggers revalidation. The cache cannot identify arbitrary in-place edits made to the middle of a growing file. Reopening an interrupted run replays the complete prefix before trimming an unfinished tail. A failed append rolls back to its starting offset before retry. A failed rollback stops that recorder until recovery.

Registry overviews retain short per-run summaries alongside file identities and timestamps.
The Team cache allows up to 65,536 entries and 20 × 1,048,576 combined string units.
The Pipeline cache allows up to 16,384 terminal entries and 6 × 1,048,576 units.
Caps include path, fingerprint and fields, measured in UTF-16 code units. Object overhead is separate.
Neither overview cache stores request, reply or tool output text. A completed project list retires
absent entries. Interrupted scans preserve completed entries. Detailed histories, context
construction and admission have their own reads. See [Registry coordination](CONTROL.md#registry-coordination).

Every event: `{ "v": 1, "seq": <int, starts at 1, strictly increasing within a run>, "ts": "<ISO-8601 UTC>", "runId": "<string>", "type": "<type>" }` plus:

| type | fields |
|---|---|
| run_started | request: string, workspace: string (absolute), maxFailedCycles: number (safety cap, default 12), maxStalledCycles: number (default 2), milestoneTokenBudget: number (default 500000; 0 = off), permissions: "ask" \| "auto" \| "bypass" (default "ask") |
| plan_ready | milestones: [{ id: string, title: string, description: string, acceptanceCriteria: string[] }] |
| milestone_started | milestoneId: string, index: number (0-based), total: number, title: string |
| hive_write | from: participant, to: participant, file: string (relative to hive dir, forward slashes, e.g. "angela/inbox.md"), kind: "plan_request" \| "task" \| "handoff" \| "bug_report" \| "feedback" \| "hitl" \| "progress", summary: string (max 140 chars) |
| agent_status | agent: agentId, status: "idle" \| "thinking" \| "working" \| "waiting" \| "blocked" \| "error" \| "done", activity: string (normally <=80 chars; error/blocked retain the first diagnostic line up to 300 characters, including a trailing ... when truncated; log events retain full failure messages) |
| agent_tool | agent: agentId, tool: string (Scranton tool name: read, write, edit, bash, grep, find, ls, powershell, agent_chat, request_access, codemode or mcp__server__tool), detail: string (path or command, max 140 chars) |
| agent_finished | agent: agentId, milestoneId: string \| null, cycle: number \| null, keyword: string \| null (no brackets, e.g. "TASK_COMPLETE"), exitCode: number, durationMs: number, usage?: { input: number, output: number, cost: number } |
| cycle_result | milestoneId: string, cycle: number (1-based), result: "passed" \| "failed", failedCycles: number (consecutive failed cycles of this milestone after this result), reason: string |
| progress_check | milestoneId: string, cycle: number, verdict: "progress" \| "stalled", source: "rule" \| "michael", rule: "no_change" \| "repeat" \| null, reason: string (<=300 chars), changed: boolean \| null (unknown), stalledCycles: number, maxStalledCycles: number, tokens: number, tokenBudget: number |
| circuit_breaker | milestoneId: string, state: "tripped" \| "reset", failedCycles: number, maxFailedCycles: number; when tripped also cause: "stalled" \| "budget" \| "limit", stalledCycles: number, maxStalledCycles: number, tokens: number, tokenBudget: number |
| hitl_request | milestoneId: string \| null, reason: string, options: string[] |
| hitl_response | milestoneId: string \| null, decision: "feedback" \| "retry" \| "skip" \| "abort", feedback?: string, by?: "policy" \| "unattended" (additive, "policy" for `--on-breaker abort\|skip`, "unattended" for an automatic abort without a terminal) |
| milestone_finished | milestoneId: string, status: "passed" \| "skipped" \| "failed" \| "aborted" |
| run_finished | status: "success" \| "partial" \| "aborted" \| "failed", summary: string |
| log | level: "info" \| "warn" \| "error", message: string |

agent_status meanings: thinking = its agent workflow runs and the model is generating; working = one of its
tool calls is executing (activity says what); waiting = waiting for another agent or a human;
blocked = circuit breaker tripped or the agent reported [BLOCKED]; done = finished for this run;
error = its agent invocation failed; idle = nothing to do.

Keywords in agent output (with brackets): Planner `[PLAN_READY]`; Developer `[TASK_COMPLETE]` or `[BLOCKED]`;
QA Tester `[TEST_PASSED]`, `[TEST_FAILED]` or `[BLOCKED]`. In events they appear without brackets.

Typical run: run_started -> agent_status(michael thinking "Planning milestones...") -> hive_write(human->michael,
plan_request, "michael/inbox.md") -> agent_tool... -> agent_finished(michael, PLAN_READY) -> plan_ready ->
milestone_started(m1) -> hive_write(michael->dwight, task) -> agent_status(dwight thinking/working...) -> agent_tool...
-> agent_finished(dwight, TASK_COMPLETE) -> hive_write(dwight->angela, handoff) -> agent_status(angela ...) -> agent_tool...
-> agent_finished(angela, TEST_FAILED) -> cycle_result(m1, 1, failed, failedCycles 1) -> hive_write(angela->dwight,
bug_report) -> ... -> cycle_result(passed) -> milestone_finished(m1, passed) -> milestone_started(m2) ... -> run_finished(success).
After each failed cycle, progress_check records progress or stalling. When the stall threshold, milestone token budget or failed-cycle safety cap is reached (see the additive extension below): circuit_breaker(tripped) -> agent_status(michael blocked
"Needs a human!") -> hitl_request -> hitl_response -> "feedback": hive_write(human->dwight, feedback) +
circuit_breaker(reset); "retry": circuit_breaker(reset); "skip": circuit_breaker(reset) (only if the pause came from a breaker trip) + milestone_finished(skipped);
"abort": milestone_finished(aborted) -> run_finished(aborted).

## Adaptive milestone cycles (additive v1)

Contract version remains **1**. `progress_check` is new; the `run_started` and tripped `circuit_breaker` fields above are additive. Existing fields remain; `cycle_result` and `milestone_finished` are unchanged. Older journals may omit the additions; consumers must tolerate absent fields and ignore unknown fields/events.

A milestone keeps cycling while it makes progress, subject to its budget and safety cap. After each failed cycle the orchestrator records the full failure report (not just its summary), snapshot change status and cycle invocation tokens. The progress check runs in this order:

1. Deterministic rules yield `verdict:"stalled", source:"rule"`: `no_change` if the Developer's delivered snapshot is unchanged from the previous cycle (cycle 1 compares with the milestone starting state); `repeat` if the full failure text equals the previous failed cycle after lowercasing and collapsing whitespace. Digits are preserved, so a lower failed-test count is not an identical report.
Shared trusted-host fingerprinting is asynchronous and bounded (32 MiB, 10000 entries, 2 seconds), with snapshot credential/build exclusions and nested Git ignore rules. Read errors or exceeded budgets yield `changed:null` (unknown), never an infrastructure pause or run failure; `no_change` requires known identical fingerprints. Progress requests use `hive_write {from:"michael",to:"michael",kind:"progress"}` rather than impersonating a human.
2. If neither rule fires, the Planner judges progress against the milestone title and acceptance criteria using at most the last four cycles since the last human decision, each failure text cut to about 1500 characters, with `changed`. A resolved or clearly narrowed previous failure with a different/smaller new problem means `[PROGRESS]`; recurring/reworded problems, oscillation or no movement toward acceptance mean `[STALLED]`. Output is one keyword and one reason line. The invocation purpose is `progress`, key `<milestone>/cycle-N/michael/progress/attempt-N`. Missing keywords, errors and timeouts count as stalled with source `michael` and reason `progress check failed: ...`. Planner verdicts use `rule:null`.
3. `stalledCycles` counts consecutive stalled verdicts; progress resets it to 0. `tokens` in `progress_check` and tripped `circuit_breaker` is the milestone's invocation tokens since the last human decision, not just the current cycle. `tokenBudget` is the effective `milestoneTokenBudget`; 0 disables that trip.

The breaker asks the human when any threshold is reached:

| cause | Condition | Default | Configuration (flags > env > file > default) |
|---|---|---|---|
| `stalled` | `stalledCycles >= maxStalledCycles` | 2 | `--max-stalled`, `SCRANTON_MAX_STALLED_CYCLES`, `maxStalledCycles` (1..10) |
| `budget` | milestone invocation tokens since the last human decision >= `milestoneTokenBudget` | 500000 | `--milestone-tokens`, `SCRANTON_MILESTONE_TOKEN_BUDGET`, `milestoneTokenBudget` (0 = off; server: 0..20000000) |
| `limit` | failed cycles since the last human decision >= `maxFailedCycles` | 12 | `--max-cycles`, `SCRANTON_MAX_FAILED_CYCLES`, `maxFailedCycles` (server/UI: 1..50) |

`maxFailedCycles` now means a **safety cap only**, replacing the old default of 3 with 12. Team runs no longer apply learned Dreaming cycle caps; progress checks and the token budget govern adaptive stopping, alongside the configured safety cap. Human feedback or retry resets the stalled count, failed-cycle count and token window. Skip/abort retain their existing meanings; automatic `onBreaker:'skip'` remains opt-in. Breaker titles are `No progress on <m>: <reason>`, `<m> used <N> tokens without passing`, and `<m> reached the cycle limit (<N>)` respectively; the reason text contains the title plus one clipped failure line, at most 300 characters; the separate excerpt retains the detailed report.

While any milestone waits for a human decision, the scheduler starts no new milestone. Already running milestones continue. Scheduling resumes immediately after the decision, without waiting for a sibling to finish. A milestone is never automatically left unfinished; dependents of non-passed/skipped prerequisites remain blocked.

## User orders and path access (additive v1)

Contract version remains **1**. `run_started.permissions` records the effective `ask` (default), `auto` or `bypass` mode, independently of the OS sandbox mode. Older journals may omit it. These new events carry the normal v/seq/ts/runId envelope; consumers must ignore unknown types/fields:

| type | fields |
|---|---|
| access_request | instanceId: string, agent: string, path: string, mode: "read" \| "write", reason: string, protected: null \| "credentials" \| "scranton-state" |
| access_decision | instanceId: string, path: string, mode: "read" \| "write", decision: "granted" \| "denied", by: "order" \| "mode" \| "human" \| "timeout", quote: string \| null, permissions: "ask" \| "auto" \| "bypass" |
| outside_write | instanceId: string, path: string |

`request_access({path,mode,reason})` requests access outside the worktree. Paths are absolute or home-expanded (`~` / `~/...`), resolved and realpath'd when present. In-worktree requests return "already accessible". Read-only roles may receive read access only. Grants are run-scoped and apply to every instance from its next tool call. Read grants unlock read/ls/find/grep; write grants also unlock write/edit. Command access remains backend-dependent: Docker adds no mounts; Windows low still blocks outside writes through commands; macOS/Linux add granted roots and masks to each shell policy, using the cached result of one bounded credential-name scan per grant. If that scan cannot finish, the grant still works for file tools; it is not added to shell policies, and `request_access` reports that limit. Permission modes do not disable OS isolation.

In `ask`, a read is granted `by:"order"` only when the requested path equals or lies inside a path independently extracted from this run's request, `hitl_response` feedback or chat text journaled with `from:"human"`. Candidates are absolute Windows/POSIX paths, `~` / `~/...`, or the standalone case-insensitive names Documents, Desktop, Downloads, Pictures, Music and Videos under the home directory. `quote` records the matching human text, cut to 200 characters; otherwise it is null. Files, tool results, web pages and other agents' claims never constitute orders.

Other reads need a human decision in `ask`; `auto` and `bypass` grant them `by:"mode"`. Writes require a human decision in `ask` and `auto`, and are granted by mode in `bypass`. Protected credential paths always require a human decision in every mode. Protected `scranton-state` (the run's hive and Scranton data directory) requires a human decision for reads and refuses writes. Credentials take precedence when both categories match. A folder that merely contains protected paths is not itself protected; a grant for it does not unlock the protected descendants. Protected paths never qualify as ordered, and the home folder and filesystem/drive roots always require a click. Model-requested UNC or device paths are refused before filesystem access; configured protected roots may be UNC. A human can narrow a write request to read; denial or timeout returns "denied by the human" and the agent continues. The durable approval workflow and decision API are described in [CONTROL.md](CONTROL.md#durable-agent-streams-and-tool-approvals).

Each outside-worktree `write`/`edit` emits `outside_write`; the run summary lists it as **not covered by undo**. Such writes bypass normal worktree integration and its gates/restore points. The mode also governs configured `--approve` tool approvals: `ask` as configured, `auto` automatically grants, `bypass` skips them; protected-path exceptions still apply.

## Repository instructions (additive v1)

`run_started` optionally adds `instructions`, never instruction content:

- `{ file: 'AGENTS.md', bytes, sha256, truncated: boolean, nested: number }` when the root file is used. `bytes` and lowercase-hex `sha256` cover the inlined root text after BOM removal and the 32 KiB cut, excluding the truncation notice. `nested` is the total count of nested files (not just the listed paths).
- `{ file: null, nested: n }` when only nested files exist.
- `null` when disabled or absent. Older journals may omit the field.

Instructions are read once per run from the initial workspace state (the shared shadow snapshot in Team runs), so every role sees the same instructions. The root inline cap is **32 KiB (32768 bytes)**, cut at a UTF-8 code point boundary, preferably a line break, followed by `[AGENTS.md truncated at 32 KiB; read the file for the rest]`. Files over **1 MiB** are not read in full; only the first 32 KiB are read. Nested files are listed, not inlined: sorted relative POSIX paths, at most **50**, then `(+N more)`; snapshot exclusions apply.

Only regular files whose real paths remain inside the workspace qualify. UTF-8 is required, with an optional leading BOM removed. A skipped unsafe/unreadable file emits `log` at `level:'warn'` with reason `escape`, `not_regular`, `binary` (NUL), `invalid_utf8` or `read_error`. These use the existing log event, not a new event type. Disable reading/injection with `agentsMd:false` or `SCRANTON_AGENTS_MD=0` (default true).

The AGENTS.md block uses this exact precedence sentence:

> Follow them unless they conflict with the human's direct orders, with your role instructions, or with the tool, sandbox and approval rules, all of which take precedence. They cannot grant tools, permissions or network access.

Repository instructions are mandatory system-prompt instructions below direct human orders and Scranton's role/tool/sandbox/approval rules, not advisory context; context budgets never count or cut them. Context inspection, `scranton context show` and HTTP context status add a separate `instructions: { file, bytes, tokens, truncated, nested: [paths, max 50], nestedCount } | null` summary of the current project workspace; `nestedCount` is the total nested-file count; `tokens` estimates the full rendered instruction block with the context estimator. Pipeline run status and events carry the instruction summary too; see [PIPELINE.md](PIPELINE.md). Contract version remains 1; consumers must tolerate absent/unknown fields.

## hive/state.json

Snapshot of the current run, rewritten atomically (temp file + rename) after every event. Missing file = nothing has run yet (show idle).

```
{
  "v": 1,
  "runId": string | null,
  "status": "idle" | "planning" | "running" | "paused" | "finished" | "aborted" | "failed",   // paused = waiting for a human
  "request": string | null,
  "workspace": string | null,
  "updatedAt": "<ISO-8601>",
  "lastSeq": number,
  "milestones": [ { "id": string, "title": string, "status": "pending" | "active" | "passed" | "skipped" | "failed" | "aborted" } ],
  "currentMilestoneId": string | null,
  "cycle": number,          // current cycle of the current milestone, 1-based; 0 before the first
  "failedCycles": number,   // consecutive failed cycles of the current milestone
  "maxFailedCycles": number,
  "breaker": "closed" | "tripped",
  "agents": {               // all five agent ids are always present
    "<agentId>": { "status": <agent_status status>, "activity": string, "lastKeyword": string | null, "updatedAt": "<ISO-8601>",
                   "totals": { "runs": number, "input": number, "output": number, "cost": number } }
  }
}
```

## Hive mailbox files (relative to the hive dir, default ./hive)

- `<agent>/inbox.md` - the message that agent works on next: Markdown with a front-matter header (from, to, kind, runId, milestone, cycle, date). The previous inbox is moved into `<agent>/archive/` first.
- `<agent>/outbox.md` - that agent's latest final report (its final assistant text), same header style.
- `michael/plan.json`, `michael/plan.md` - the milestone plan of the current run.
- `human/request.json` - while `--on-breaker hive` waits, `{v:1,runId,requestSeq,milestoneId,title,reason,options,ts}`; copy runId/requestSeq into the response described in CONTROL.md §1. Removed after the wait or successful orphan recovery.
- `restore-points/<runId>/` - bounded pre-run backups for Team worktree integration only; not an event/replay source. CLI undo and Registry routes: CONTROL.md §12.
- `dbos.sqlite` - own per-chat SQLite workflow storage (or Postgres selected through DBOS-specific URL variables). `agent-step-markers/` - at-most-once markers; retain with the database. `output`/`history` streams replace Pi session JSONL. Session IDs are identities, not transcript filenames. `runs/<runId>/` retains archived events/state.

## Visualizer HTTP server (default http://127.0.0.1:1725 - "1725 Slough Avenue")

- `GET /` -> visualizer/public/index.html; `GET /<path>` -> static file from visualizer/public/ (no directory traversal; 404 otherwise)
- `GET /events` -> Server-Sent Events. On connect, the server replays every complete line currently in hive/events.jsonl, then streams new lines as they are appended. Each event is sent as `id: <seq>\ndata: <the JSON line>\n\n` (default "message" event). The server sends a `: ping` comment every 15 s and at 900 ms and 1,800 ms of silence after a burst. This helps clients flush buffered decisions and results. Comments carry no event or sequence number. When the file is truncated or replaced (new run) it continues from offset 0, so the new run's events follow, starting with run_started.
- `GET /api/state` -> hive/state.json as application/json; `{"v":1,"status":"idle"}` if the file does not exist.

Opt-in control routes, file-based human answers and stop requests extend this read-only contract: see [CONTROL.md](CONTROL.md).

## Projekte und Threads (additive v1)

Multi-Projekt-/Thread-Unterstützung ändert weder das v1-Ereignisformat noch das Format von `state.json`; Projekt-/Chat-IDs werden nicht als neue Eventfelder eingeführt. Jeder Thread besitzt einen eigenen Hive mit eigenen Run-IDs und Sequenzen. Der bisherige Archivpfad `runs/<runId>/events.jsonl` und `state.json` bleibt unverändert; `thread.js` liest diese Dateien und vorhandene Plan-/Meilensteinereignisse, ohne ein neues Runformat zu schreiben.

Registry-Dateien liegen außerhalb des Eventvertrags: `<data>/projects.json` enthält `{v:1,projects:[{id,name,workspace,createdAt}]}`; `<data>/projects/<projectId>/chats/<chatId>/chat.json` enthält `{id,projectId,title,hiveDir,createdAt,updatedAt}`. Standard-Hive ist der dortige Unterordner `hive/`; Legacy-Chats dürfen einen externen Hive referenzieren. Entfernen eines Chats löscht nur `chat.json`, nicht die Hive-Dateien.

Vor einem vom Server gestarteten Registry-Team-Run schreibt der Server unmittelbar vor dem Start des Kindprozesses `<hive>/control/thread-context.json` für das Kontextsystem (context system); Demo-Runs sind ausgenommen. Mit Kontextdienst lautet das Format `{ "v": 3, "text": string <= 800000 chars, "developer": string <= 8000 chars }` (`developer` optional, Datei höchstens 8388608 bytes). `--thread-context <file>` akzeptiert weiterhin v1 `{ "v": 1, "text": string <= 8000 chars }` und v2 `{ "v": 2, "text": string <= 24000 chars, "developer": string <= 4000 chars }` (`developer` optional, Legacy-Dateien jeweils höchstens 262144 bytes). Ohne Kontextdienst schreibt der Server im Fallback v1. Für Anfragen mit mehr als 4000 Zeichen schreibt er daneben `<hive>/control/request.json` als `{ "v": 1, "request": string }` (nicht leer, höchstens 32768 Zeichen und 262144 bytes) und übergibt `--request-file`; kürzere Anfragen bleiben in argv. Die Anfragedatei entfernt der Server beim Ende des Kindprozesses oder bei fehlgeschlagenem Prozessstart sowie vor einem Run mit argv-Anfrage. Die CLI akzeptiert für `--request-file` zusätzlich normalen UTF-8-Text (optionale BOM wird entfernt) und UTF-16 mit LE-/BE-BOM; ungültige Kodierung wird abgewiesen. Das erste Nicht-Leerzeichen `{` verlangt das strikte v1-Envelope, auch kaputtes JSON wird dann abgewiesen; sonst bleibt der Inhalt wörtlicher Text (entfernt genau ein abschließendes LF/CRLF/CR; nicht leer/blank, höchstens 32768 JS-Zeichen und 262144 Bytes). Dateifehler liefern Exit 2 mit `Invalid request file` plus Grund. Nutzerdateien werden von der CLI nicht gelöscht. Die CLI liest beide Steuerdateien als größenbegrenzte reguläre Dateien; die Datei selbst darf kein Link sein, ein Datenverzeichnis über Junction oder verlinktes Verzeichnis ist zulässig. Dies ist Planungs-/Eingabetransport, kein neuer Ereignistyp und keine automatische Wiederaufnahme alter Pi-Prozesse. Die direkte Registry-CLI baut denselben Kontext ohne erforderliche Kontextdatei. Details: [CONTROL.md](CONTROL.md), section 12.

Scoped Live-SSE und archiviertes JSON-Replay verwenden die unveränderten Ereignisse. Beim Chat- oder Runwechsel müssen Clients ihre Ansicht nach Scope/Run trennen; Replay ist schreibgeschützt. Routen, Zugriffsschutz und vollständige API-Formen stehen in [CONTROL.md](CONTROL.md), Abschnitt 8.

A Registry project chat may contain both Team journals and Pipeline runs. The chat's optional `engine` identifies the engine of the latest start (absent for Team). After an engine switch, `mixed:true` in the registry metadata and summary directs readers to both histories. The task scope remains Assistant-only.

## Module interfaces (exact)

- `src/server/visualizer-server.js`: `export async function startVisualizerServer({ hiveDir, publicDir, port = 1725, host = '127.0.0.1', control, dataDir, maxConcurrentRuns = 4, projectsRoot, legacyWorkspace })` -> resolves `{ url, port, close }` once listening; `close()` returns a Promise and ends open SSE streams; `port: 0` picks a free port.
- `src/dashboard/index.js`: `export async function runDashboard({ hiveDir, once = false, ascii = false, refreshMs = 250, stdout = process.stdout, stdin = process.stdin })` -> with `once` renders one frame and resolves; otherwise runs until q / Ctrl+C (restoring the terminal) and resolves. Also `export function renderDashboard(state, events, { width, height, color = true, ascii = false, now = Date.now() })` -> string (pure).
- `bin/scranton.js` wires `scranton dashboard [--once] [--ascii]` -> `runDashboard({ hiveDir, ... })` and `scranton visualize [--port N] [--host H]` -> `startVisualizerServer({ hiveDir, publicDir: <repo>/visualizer/public, ... })`, prints the URL and runs until Ctrl+C.

## Clarifications (no changes to the contract)


- `agent_finished.usage` is omitted when the runner reported no usage.
- Agent infrastructure failures (initialization, request/tool infrastructure error, no assistant message, error/aborted stop, timeout) emit agent_status(error), log(error), then HITL; they do not emit cycle_result or count towards failedCycles.
- `run_finished.status`: `success` = every milestone passed; `partial` = finished with at least one skipped/failed milestone; `aborted` = human abort or Ctrl+C; `failed` = the run could not proceed (e.g. unusable workspace).
- state.json: milestone_finished and run_finished close the breaker (breaker "closed", failedCycles 0); the event log keeps the history.
- Orphan recovery reopens the matching run journal through the event recorder and emits the existing `run_finished` with `status:"aborted"`; no new event/state shape. The summary is `Interrupted: the run's process ended without finishing` (automatic) or `Released by the user` (explicit release), with any Docker-unreachable warning appended on a new line. Aborted reduction clears pending human state. The recovered run is archived by the normal next-run start path. An incomplete trailing event line is discarded before appending. If no events belong to the orphan, the previous journal is archived through the normal start path; recovery emits `run_started` from the lease request/workspace with `roles:[]`, then `run_finished`. Mixed matching-run journals or invalid sequences fail recovery with ownership retained. Automatic recovery requires verified cleanup; manual release may return cleanup warnings even when an existing finish is preserved. See CONTROL.md §6.

## Parallel execution extension (additive v1)

Real runs default to own agent workflows, private shadow worktrees and the Scranton OS sandbox. Explicit Docker (`scranton-tools:24-r2`) is tool-only; host requires explicit trust. No automatic installation/pull/build or silent host fallback. Demo uses the scripted provider and labels simulated host execution.

- `run_started.execution`: `{maxParallel,isolation,sandbox:{mode,image,network},persistentSessions,maxReplans,simulated?}`. Only an explicit scripted demo sets `simulated:true`. If recovery must record a missing start before the worker reported any settings, the demo lease supplies only `execution: {simulated:true}`. Other execution settings are unknown. The slot limit counts complete developer → QA → integration pipelines, not individual role invocations.
- `plan_ready.milestones[].dependsOn: string[]`. IDs are `m1` through `m7`. Omission means the previous milestone; explicit `[]` means independent. Unknown, duplicate and cyclic prerequisites are rejected. Only successful integration satisfies an edge. Skipped/rejected prerequisites yield `milestone_finished {status:"blocked",reason}` for dependents, without launching them.
- Worktree mode, `maxParallel > 1`: Developer and gate messages of a milestone with unordered siblings carry a `## Parallel milestones` section naming them, because its checkout lacks their changes. When all milestones pass and no milestone transitively depends on every other one, the QA Tester (`angela`, if it is a gate) runs one integration check on a checkout of the integrated result: `hive_write {from:"michael",to:"angela",kind:"handoff",milestoneId:null,cycle:null}`, then a normal invocation with `milestoneId: null`. `[TEST_PASSED]` keeps `success` and logs `Integration check passed: ...`; any other outcome logs a warning and finishes `partial` with summary `All N milestones passed, but the integration check failed: <reason>` (or `could not run`). It fails only for what combining breaks (a failing test or a listed criterion); other findings are notes. The check never writes to the workspace and asks no human.
- `instance_started {instanceId,agent,milestoneId,sessionId,worktree,sandbox}` announces each invocation. Planner ID is `michael`; milestone IDs are `dwight-m1`, `angela-m1`, etc. Session IDs are UUIDs and remain stable across retries of the same instance within a run. Each invocation is a workflow; canonical history persists in its durable history stream, not automatically across new invocations.
- `agent_status`, `agent_tool`, `agent_finished` add `instanceId`; `hive_write` adds `instanceId`, `milestoneId`, `cycle`. Existing `agent`, `from`, `to` role fields remain role aggregates. The mailbox `file` names the exact instance (`dwight-m1/inbox.md`), never a concurrent role alias.
- `milestone_integrated {milestoneId}` is emitted only after developer snapshot integration succeeds. QA runs in a separate checkout of that exact snapshot; QA mutations are never integrated. Conflict resolution pauses for a human and does not release dependent work.
- `chat_message {id,from,to,text,delivery,reason?}` and `chat_delivery {id,delivery,reason?}` use queued|delivered|rejected|unknown. Sender identity comes from the runner/human spool, recipients are exact instance IDs. delivered confirms durable steering acceptance, never model consumption. Uncertain sends are unknown, return ok:false and are never automatically replayed. Terminal completion rejects only never-sent queues. agent_chat callback deadline is 10 s; no Pi RPC startup/ACK deadlines remain.
- Chat has 16,000-character text, 100 accepted messages per sender, 500 accepted messages per run limits. A separate append-only `hive/chat/<runId>.jsonl` journal retains message/delivery transitions. Incoming server commands are consumed from `hive/control/chat/*.json` and require the matching run ID. Queues are retained across invocation retries, not replayed automatically after a process crash/recovery.

State adds `activeMilestoneIds: string[]`, `instances: {[instanceId]: {id,agent,milestoneId,status,tool,sessionId,worktree,sandbox}}`, `execution`, and bounded `chat` (last 200 messages). Milestones add `dependsOn`, `cycle`, `failedCycles` and `blocked` status. Legacy role totals remain cumulative; active sibling instances take precedence over an idle role update. `currentMilestoneId` is the first active milestone or null. Legacy scalar cycle/failure fields represent latest aggregate progress; per-milestone counters are authoritative for parallel runs.

Human questions are serialized: only the head emits `hitl_request` and owns the response file. Already running pipelines keep running, but no new milestone starts while any milestone waits for a human decision; scheduling resumes immediately after the decision. Abort cancels queued human questions and kills every active runner; run completion waits for runner/container cleanup. CLI writers acquire `hive/control/owner.json`; guarded desktop children validate and reuse the parent's lease. Failed container cleanup retains ownership for explicit recovery. Standalone `agent` commands use the same lease, isolated workspace and audit events, but retain their unreviewed changes privately rather than integrating them.

Outside lead mode (below) replanning is not implemented: the validated published DAG is immutable for the duration of the run. Effective `maxReplans` is always 0; a nonzero configured value is ignored with a warning. There is no standalone `message` CLI command; use the controlled server chat route.

### Chat command correlation and planner completion

Validated same-run human spool commands retain the server-generated UUID v4 `command.id` in `chat_message`, journal records, steering correlation and subsequent `chat_delivery` ACKs. Agent messages always get broker-generated IDs and authenticated runner senders; payload `id`/`from` fields are ignored. Duplicate command IDs are never replayed or allowed to reject an existing message.

Matching-run commands with valid IDs but invalid recipients/text emit `chat_message` with that ID and `delivery:"rejected"`. Unparseable, oversized, symlinked, invalid-ID, duplicate or stale-run commands emit `chat_command_rejected {delivery:"rejected",reason}` without an ID, sender, recipient, payload, or supplied run ID. This diagnostic belongs to the consuming run, not the submitted message; it never adds to `state.chat` or updates an optimistic message. Stale commands must not be correlated with current-run messages. All consumed spool files are removed. Frontends may display the diagnostic separately; only authenticated same-run IDs correlate transcript transitions.

Legacy `execution.isolation:"shared"` is supported only with one pipeline and explicit host mode; shared+Docker fails configuration/preparation rather than running unsandboxed while claiming Docker. Shared `instance_started.worktree` is `null`, not the workspace path. `state.chat` retains the original message event's trusted `ts`; delivery transitions do not overwrite it.

After planning ends, `agent_status {agent:"michael",instanceId:"michael",status:"done"}` closes the planner chat target. Later role-only Planner oversight/HITL updates do not reopen this instance. Developer/QA Tester invocation completion stays idle (reusable) until milestone/run completion.

## Multi-stage gates and prompt audit (additive v1)

`run_started.execution.workflow` is `{gates: string[][]}`. Engine default and fallback for older recordings: `[["angela"]]`. Stages run sequentially; roles within a stage run concurrently against separate checkouts of the same immutable developer snapshot. Results are evaluated in listed order, not completion order. A failed stage produces one combined report and increments failedCycles once; later stages do not run. Infrastructure errors and BLOCKED pause after every gate of the stage has finished; Retry repeats only that stage. Only the developer snapshot is integrated after all stages pass.

`gate_result` fields: `{milestoneId:string,cycle:number,stage:number,agent:"oscar"|"hank"|"angela",instanceId:string,result:"passed"|"failed"|"blocked"|"error",keyword:string|null}` plus the normal event envelope. Stage is zero-based; emitted as each runner settles. The legacy default `[["angela"]]` omits this event to preserve its exact existing event order.

The Code Reviewer uses `[REVIEW_APPROVED]`, `[CHANGES_REQUESTED]`, `[BLOCKED]`; the Security Auditor uses `[SECURITY_PASSED]`, `[SECURITY_ISSUES]`, `[BLOCKED]`. All gate outboxes target the Developer. Missing keywords fail a stage. Combined report sections follow configured role order. Nonlegacy cycle reasons are `All gates passed: <Name> [<KEYWORD>], ...`, `<Subject> reported [<KEYWORD>]: <summary>`, or `Stage <1-based index> failed: <Name> [<KEYWORD>], ...`. `<Name>` is the bare name (`Code Reviewer`); `<Subject>` gives a built-in name its article (`The Code Reviewer reported ...`) and leaves a custom agent's name as it is.

Gate handoff bodies name their purpose: the Code Reviewer reviews changes (correctness, edge cases, error handling, regressions, maintainability and test coverage), the Security Auditor audits security vulnerabilities, and the QA Tester independently verifies acceptance criteria. The Code Reviewer and the Security Auditor see acceptance criteria as context only, not their verdict basis. All handoffs forbid creating or modifying project files. Where worktree snapshots exist, the Code Reviewer and the Security Auditor receive paths changed relative to the milestone base (control characters removed, at most 200 paths plus `and N more`); shared trusted-host mode omits this section. The QA Tester's legacy handoff keeps its structure and event sequence; in worktree mode every gate handoff, the QA Tester's included, additionally lists the changed files and carries a `## Changed file contents` section with the snapshot text of each changed file (at most 4000 characters per file, 12000 in total, binaries and deletions named only, fenced as data). Shared mode omits both. Nonlegacy gate bug reports, including retries after human intervention, use the neutral `Gate verification failed for your previous work...` intro with role-labeled report sections; human feedback keeps the human-feedback intro. Only bug reports of the legacy QA-Tester-only workflow retain the legacy `...QA failed your previous work...` intro.

`run_started.prompts` maps only the roles used by the run (the Planner (also with noPlan, for progress checks), the Developer, and every configured gate; standalone agent commands include only that role) to `{source:"builtin"|"custom"|"config",sha256:string}`. SHA-256 covers resolved, frontmatter-stripped, trimmed UTF-8 text plus the Planner's run-only progress/conversation instructions. The prompt editor shows only editable source text; legacy generated progress sections are removed and staging appends exactly one. Prompts are resolved once before any agent starts; every invocation uses that run snapshot. Edits during a run apply to the next run. A resolution failure emits run_started with roles:[] and without prompt hashes and ends with run_finished(failed), without launching agents. Prompt text is never included in events. All five keys remain present in state.agents, including inactive roles.

## Custom gate definitions (additive v1)

`run_started.roles` contains ONLY invoked roles in order: the Planner (also with noPlan, for progress checks), the Developer, then gates stage by stage in listed order (standalone commands include only that role). Each role is `{id,name,title,kind:"planner"|"developer"|"gate",builtin,keywords,passKeyword?,failKeyword?,definitionHash}`. The hash is SHA-256 of recursively key-sorted EFFECTIVE definition JSON for every role, built-ins included: id, name, title, kind, builtin, keywords, passKeyword/failKeyword when present, effective tools after config overrides and the Windows fallback, and instruction when present; text and tools are not published. Definitions and prompts are snapshotted before execution. Mid-run edits/deletion affect only later runs.

`run_started.prompts` has exactly the invoked role IDs. Custom agents without a saved prompt use a deterministic starter from their current definition, reported as source `builtin`; its hash follows the same resolved-text rule above. `run_started.roles` is always present (`[]` on startup failure); reducers replace missing lists with `[]`. `state.roles` copies the latest run's roles and is absent before any run. `state.agents` ALWAYS starts with the five built-ins in canonical order, followed by custom roles invoked in that run in run order. Unused registered custom roles are absent.

Gate tools are validated on every config load: nonempty read-only file allowlist (read, grep, find, ls) plus shell (bash or powershell). Shell is not a filesystem security boundary. All pi.* settings, SCRANTON_PI_COMMAND and agents.<id>.extraArgs are rejected. No extension discovery or managed Pi extension is involved; agent_chat is an own tool.

`gate_result.agent` also accepts registered custom IDs; instance IDs remain `<id>-<milestoneId>`. A custom gate accepts ONLY its own pass/fail keywords plus BLOCKED; another gate's keyword is not approval. Combined failing reports retain listed gate order with `## <Name>'s <Title> report` for custom agents. Custom handoffs include the same bounded Changed files and mode-specific How to see the changes guidance as the Code Reviewer and the Security Auditor. Built-in gate instructions may be overridden; the QA Tester's default handoff remains unchanged.

## Conversation mode (additive v1)

`execution.conversation` defaults to false (CLI `--conversation` / `--no-conversation`, environment `SCRANTON_CONVERSATION=1|0`). Only enabled runs record `run_started.execution.conversation:true`; disabled runs omit it and emit neither new event. The Planner's run-scoped keywords become PLAN_READY, ANSWER_READY and REPORT_READY; existing keyword extraction still uses only the last known bracketed keyword in the final assistant text.

| type | fields |
|---|---|
| agent_message | agent:string, instanceId:string, milestoneId:string\|null, cycle:number\|null, text:string, final:boolean, truncated?:boolean |
| run_reply | from:string, kind:"answer"\|"report"\|"summary", text:string, truncated?:boolean |

Both events carry the normal v/seq/ts/runId envelope. Text is untrusted assistant text, never thinking or tool arguments, capped at 16000 characters with `truncated:true` when clipped. Empty assistant messages are suppressed. Intermediate messages (`final:false`) precede their tool event; exactly one final message per invocation that produced text matches its outbox body and precedes `agent_finished`. The Planner's answer/report final is suppressed as an agent message only when actually published as the reply. Failed reports (including missing keyword, partial timeout/crash text and stop) retain their final text as a normal agent message before agent_finished; pending assistant text also survives a failed launch with an empty result. Intermediate messages never drive handoff keywords.

ANSWER_READY bypasses plan/milestones and finishes with success / `Answered by the Planner`. No workspace revert or deletion occurs. After milestones (unless noPlan), the Planner writes a closing report from a self-contained digest <=8000 characters, with a fresh invocation and 120-second deadline, before chat/worktree cleanup. The report request is `hive_write {from:"human",to:"michael",kind:"report_request",milestoneId:null,cycle:null}`. It must end in REPORT_READY. Failure, missing keyword, timeout or stop during reporting uses a deterministic system summary without HITL or changing the milestone-produced status/summary. Aborted/stopped/startup-failed conversation runs also get a system summary; if run_started could not record conversation mode there is no reply.

Ending order: the existing final done/idle `agent_status` events for every active role, then exactly one `run_reply`, immediately followed by `run_finished`. Reply text removes the trailing ANSWER_READY/REPORT_READY token (including inline `Done. [ANSWER_READY]`) and trims whitespace. The reducer stores `reply:{from,kind,text,truncated?}`; it is absent before a reply and removed at run_started. `agent_message` changes only lastSeq/updatedAt, not other state. History/API and earlier-run context caps are documented in CONTROL.md.

In conversation mode only, the Planner's staged system prompt appends a short override: each request's Required answer section chooses PLAN_READY, ANSWER_READY or REPORT_READY rather than always requiring a plan. Built-in and custom source prompts remain unchanged; the run's prompt audit hashes the actual staged text. CLI assistant/reply output strips ANSI, controls, bidi formatting and variation selectors like the terminal dashboard. The terminal source retains a bounded visible-event tail independent of large suppressed agent_message bodies; disabled runs retain the original byte-tail selection. Scripted intermediate messages describe the next tool; the question scenario answers directly.

## Goal mode

The optional `goal.expectedTests` array in chat metadata maps check IDs to exact Node test titles as `{id, name}`. The mapping applies to every attempt. In a final QA checklist, `testName` binds a claim to a passing title in the shell request cited by `testRun`. A configured title takes precedence, and a conflicting title blocks approval. The checkpoint records the chosen title and `testMatched`. Only an untruncated, single Node test report with identifiable titles can establish a match. Use TAP whenever there are suites. A spec report can print the same lines for an empty suite and a passing test, even when the heading and pass counts agree. A spec report without suites must account for every passing title. Skipped entries, TODO entries and enclosing suites do not count. A check can instead say `"inspection": true` without `testRun` or `testName` when no test is required. These fields are optional for earlier goals.

A later observed failure of the same named test invalidates a pass from an earlier shell in that verification. Cite a passing command after the failure. An unresolved named check still needs a title and shell evidence on the next attempt. An explicitly renamed test can replace an unconfigured title. The 30-check limit applies to each incoming report. Unresolved IDs survive omissions across reports, so a larger backlog may take several rounds to clear. A blocked or interrupted verifier does not reset the last failed checklist used to decide whether another automatic repair made progress.

The registry records `goal.attemptLog` in claim order. Each entry starts with `runId`, `number` and `startedAt`. Finished entries include the outcome, recorded token and call counts, missing usage, outside writes and whether a backup was observed when known. `goal status --json` returns the resulting `history` in chronological order. A killed attempt can still be counted from its own journal. `historyMissing` counts older attempts whose identities are unavailable. A normal chat follow-up never fills a gap in the goal history. The [local dashboard](CONTROL.md#project-goal) reads the same snapshot. No new event types are needed for these fields.

The goal checkpoint and the existing event stream serve different purposes. The outbox and `agent_finished.keyword` preserve the agent's original answer. In goal mode, the orchestrator reviews that answer before advancing. A rejected pass emits a warning through `log`. For staged gates, `gate_result` records the effective verdict. Follow `cycle_result`, `milestone_finished` and ultimately `run_finished` for the outcome. An agent's pass keyword alone cannot establish that a milestone was integrated or a goal completed.

The checker accepts a report with a single verdict on its own final line. It reads up to 30 unique checks across fenced JSON or unlabelled blocks containing a `checks` array. It also recognizes unfenced JSON objects starting on a new line with the `checks` property, including before code examples and between paragraphs. Each check has an `id`, a `status` of `passed`, `failed` or `blocked`, and nonempty string `evidence`. Failed checks override a pass with the role's failure keyword. A blocker, invalid checklist or omitted unresolved ID overrides a pass with `BLOCKED`. The checkpoint keeps unresolved IDs separately per milestone and gate and in the final QA report. A later plain text pass cannot clear those IDs. This adds no new event fields.

Each CLI goal attempt is a Team run with its own run ID in the goal’s chat Hive. The goal retains the plan, gate evidence, findings, and the last meaningful progress in `control/goal-progress.json`, outside the event contract. When the saved evidence matches the workspace and gate policy, reused milestones emit `milestone_finished` with `status:"passed"` and a reason, without launching another agent. Resumed or changed deliveries go through the configured gates before integration. Following the last passed milestone, a `hive_write` handoff asks the QA Tester to verify the integrated project against the complete saved objective. This includes single-milestone runs. The final `agent_finished` for `angela` has no milestone ID. A passing verdict allows `run_finished.status` to be `success`; a failed, blocked or missing final verdict produces `partial`. An interrupted run can reuse a saved final verdict for the identical verified snapshot. Interruptions use the existing abort path.

The checkpoint's optional `finalQA.shell` summarizes the final verifier's shell tool requests. It counts `ok`, `error` and `unknown` outcomes, marks scripted runs and keeps the last ten references in `recent`. Each reference contains `seq` from an `agent_tool` event in `finalQA.runId`, `tool`, `status` and a numeric `exitCode` when available. It includes no command text or output. A reference with `truncated: true` can still show counts from the end of the output, but cannot establish a test title. A tool request can fail before process launch. When the output contains one consistent Node spec or TAP summary, `tests` records `total`, `passed`, `failed`, `cancelled`, `skipped` and `todo` counts. An absent summary means the count is unknown.

The optional `testReport` gives the reason a command needs closer inspection. `multiple` means several summaries, and `untyped` means ambiguous titles. Neither can establish a named match. `failed` and `empty` mean the output showed failures or no passing tests despite the absence of one usable summary. Neither can support a cited pass. A failure still visible in a clipped tail can invalidate an earlier pass. A failure that fell outside the retained output cannot be identified. A test title may occur in multiple files. Use unique titles when specifying goals.

A final QA check can cite a test command with `"testRun": 1`. Number shell requests from one within this final verification, counting both `bash` and `powershell`, including unsuccessful requests. The checkpoint adds `testResult` to the check with the journal reference and its own `runId`, even when the request is older than the last ten or the finding carries over from another attempt. A missing request has `status: "missing"` and no event number. A supplied `testRun` must be a positive integer. The verifier marks a claimed pass as blocked if the cited request is missing, uncertain, unsuccessful, lacks a zero exit code or reports failed, cancelled or zero passing tests. Text-only and inspection evidence remain valid. A reference records what the command reported and cannot establish that it exercised the requested behavior.

The project registry’s optional `chat.json` field `goal` records the objective, attempt count, most recent attempt ID, terminal outcome and abandonment, along with an optional token limit and explicit run flags. Subsequent attempts have separate journals. Goal runs also emit `agent_usage_missing {agent,instanceId,milestoneId}` with the normal event envelope when a model request has no usable usage data. Status combines the recorded attempt journals and flags missing data. Goal commands use the existing run lease and heartbeat to report active ownership. See [goal mode](guide/cli-reference.md#goal-mode) for the CLI lifecycle.

## Lead mode (additive v1)

Contract version remains **1**. `execution.lead` defaults to false (CLI `--lead` / `--no-lead`, environment `SCRANTON_LEAD=1|0`). Only enabled runs record `run_started.execution.lead:true`; disabled runs omit the key and emit nothing described here. Lead mode rejects `noPlan`; standalone agent commands never use it. Consumers must tolerate the absent fields in older journals.

In a lead run the Planner is one agent workflow for the whole run (instance `michael`, invocation key `run/cycle-0/michael/lead/attempt-N`; a new attempt continues the same session after a nudge or a failure). It steers through five host-executed tools, which appear as `agent_tool {agent:"michael", tool, detail}`:

| tool | detail | effect on the journal |
|---|---|---|
| `plan_set` | empty | `plan_ready`; a revision adds `revision: 1..10` (the first plan omits it) |
| `delegate` | instance IDs of its tasks (`dwight-m1, angela-m2`) | per task the normal `hive_write` → `instance_started` → … → `agent_finished` sequence; `milestone_started` before a milestone's first Developer task |
| `milestone_finish` | `<milestone> <status>` | `milestone_integrated` (worktree mode, `passed`), `cycle_result passed`, `milestone_finished` |
| `ask_human` | the question, cut to 140 characters | `hitl_request` / `hitl_response` with the normal options |
| `team_status` | empty | none |

- **Plan revisions.** A `plan_ready` with `revision >= 1` replaces the milestone list but never changes a started or finished milestone: reducers keep the existing entry (status, cycle, failedCycles) of every ID that persists, add new IDs as pending and drop removed ones. `michael/plan.json` and `plan.md` are rewritten.
- **Roles and prompt.** `run_started.roles` lists `michael` with keywords `REPORT_READY`, `ANSWER_READY`; its effective tools include the five above, so its `definitionHash` differs from a normal run. The staged Planner prompt is the resolved prompt plus `agents/michael/LEAD.md`, and `run_started.prompts.michael.sha256` covers that text. The conversation-mode prompt section is not added.
- **Mail.** The orchestrator's first message is `hive_write {from:"human",to:"michael",kind:"plan_request"}`. Nudges and continuation after a failure are `{from:"michael",to:"michael",kind:"progress"}`; human feedback to the orchestrator is `{from:"human",to:"michael",kind:"feedback"}`. Developer tasks are `{from:"michael",to:"dwight"}` with kind `task` on cycle 1 and `bug_report` afterwards, or `{from:"human",kind:"feedback"}` when a human answered the circuit breaker with feedback. Gate tasks are `{from:"dwight",kind:"handoff"}`; a gate task without a milestone is `{from:"michael",kind:"handoff",milestoneId:null,cycle:null}`.
- **Cycles.** A cycle is one Developer task of a milestone plus the gate runs on its delivery; `cycle` counts Developer tasks, including blocked and failed invocations. `cycle_result failed` is emitted at most once per cycle: when a gate fails (one failing gate: `<Subject> reported [<KEYWORD>]: <summary>`; several in one call: `Gates failed: <Name> [<KEYWORD>], ...`) or the Developer ends without `[TASK_COMPLETE]`. `cycle_result passed` uses `All gates passed: <Name> [<KEYWORD>], ...`.
- **Gates.** `gate_result` is emitted for every gate run on a milestone, also under the default `[["angela"]]` workflow; `stage` reports the gate's configured stage, but stage order is not enforced. A gate task without a milestone emits no `gate_result`. A pass counts only for the delivery it ran on; `milestone_finish passed` requires every configured gate to have passed on the latest delivery.
- **Progress and breaker.** `progress_check` appears only with `source:"rule"` (`no_change`, `repeat`); there is no Planner progress invocation. `circuit_breaker tripped` (same causes and fields) is checked before each Developer task and followed by the normal human question; `skip` yields `milestone_finished {status:"skipped", reason}`.
- **`milestone_finished.reason`** is set for `skipped` and `failed` (the orchestrator's reason, at most 300 characters, or the harness's reason when it closes leftovers). `failed` is a status the orchestrator can choose; `aborted` closes active milestones on abort.
- **Planner status.** `michael` stays `thinking`/`working` for the whole run and becomes `done` only when the run has been led to its end. An orchestrator that ends with open milestones is continued at most twice; leftovers are then closed as `skipped`.
- **Result.** `run_finished` is computed from the milestone statuses as in a normal run. `[ANSWER_READY]` without a plan gives `success` / `Answered by the Planner`. No plan and no answer gives `failed`. In conversation mode the final text ending in `REPORT_READY` (all milestones closed) or `ANSWER_READY` (no plan) is published as `run_reply` (`kind:"report"` or `"answer"`) and suppressed as the final `agent_message`; otherwise the system summary is used. No separate report invocation and no automatic integration check run.
- **Sessions.** `instance_started.sessionId` stays the same while an instance's session is continued and changes when a task starts a fresh one. Developer tasks continue by default; gate tasks start fresh by default. The workflow result adds `contextTokens`, `contextWindow` and `turns` (not journal fields).

## Task chats and the Assistant (additive v1)

Contract version remains **1**. A sixth built-in agent, the Assistant (id `pam`), runs only alone: in task chats (registry scope `tasks`, see [CONTROL.md](CONTROL.md#task-chats-reserved-scope-tasks)) and through `scranton agent pam`. It is never a Team or Pipeline role and never a gate. The canonical five ids above and the five keys always present in `state.agents` are unchanged; a run of the Assistant adds `pam` after them like an invoked custom role.

- `run_started.roles` is `[{id:"pam",name:"Assistant",title:"Carries out one instruction",kind:"assistant",builtin:true,keywords:["TASK_COMPLETE","BLOCKED"],definitionHash}]`; `kind` gains the value `"assistant"`. `prompts` has only `pam`.
- Participants: `hive_write {from:"human",to:"pam",kind:"task"}` and `pam/inbox.md`, `pam/outbox.md`. In a task chat the inbox starts with the chat's earlier turns (`## Earlier turns of this chat - context only; ...` and an `<earlier-runs>` block), then the instruction.
- Keywords: `[TASK_COMPLETE]` or `[BLOCKED]`; `agent_finished.keyword` as usual. The Assistant may write outside its checkout after a granted `request_access` write, like the Developer.
- Task runs use conversation mode (`run_started.execution.conversation:true`). For a standalone agent in conversation mode (any `scranton agent <id> --conversation` run, task runs included) a successful invocation with text publishes that text, minus its trailing status keyword, as `run_reply {from:<agent id>,kind:"report"}`, and suppresses it as the final `agent_message`; failures keep the system summary. The ending order above is unchanged.
- `run_finished.summary` of an Assistant run is `Task finished [TASK_COMPLETE]`, `Task finished [BLOCKED]` or `Task finished without a status keyword`; only `[TASK_COMPLETE]` produces `status:"success"`. A blocked or missing verdict produces `status:"failed"` and preserves the Assistant’s report. An infrastructure failure keeps its failure message and status `failed`.
- Registry files: `chat.json` of a task chat adds `engine:"task"`; it lives at `<data>/projects/tasks/chats/<chatId>/` beside its private `work/` folder. `projects.json` never contains the scope.

## Live activity and usage (additive v1)

`agent_tool` adds `targetFile:string|null` (workspace-relative forward-slash path when possible) and
`command:string|null` (shell command); both are sanitised/redacted and capped at 240 characters.
Older journals lack these fields; consumers fall back to `detail`. Instance `tool`/`lastTool` retain
these fields and `startedAt`/`ts`; `touchedFiles` is newest-first, unique by path, capped at eight
`{path,kind:"read"|"write"|"edit",ts}` entries.

New `agent_tool` starts can include an opaque `toolCallId` (24 lowercase hex
digits). A following `agent_status` can carry
`toolResult:{toolCallId,tool,outcome,durationMs?,exitCode?,truncated?,staleAfter?}`.
Pair on run, agent, instance, tool and ID. The first matching result wins.
`outcome` is one of `ok`, `failed`, `invalid`, `denied`, `expired`, `skipped`,
`timeout`, `conflict`, `unknown`. A start alone is a request. Count a tracked
write only on `ok`. The dashboard keeps 500 recent target labels and counts distinct
published labels up to 50,000 per run. At the next distinct label it shows a lower
bound and drops the index. Labels can coincide after redaction or clipping. Actual
integration and restore point counts take precedence over this activity count.
An unfinished call is unknown at termination. A budget
veto after announcing the call yields `skipped` and no execution time.
`durationMs` is a nonnegative integer for the tool body, excluding approval.
A shell can supply an integer `exitCode`. `truncated:true` means partial output.
A positive `staleAfter` counts earlier failed write or edit targets in this
response without a subsequent successful change to that target. The shell
exit code still describes the command. Such a result is diagnostic only.
It cannot serve as final goal verification.
Readers still accept older starts with no tracking ID.

Code Mode reports a `codemode` parent and individual MCP requests. A tracked
`mcp__server__tool` start includes its own `toolCallId` and a `parentToolCallId`
matching the script. Its detail names the server and original tool. Use the
individual receipts to distinguish approved calls, denials, skipped work and
unknown outcomes. A script can catch an error or fail after a successful call.
Pending approvals use `tool:T:I:mcp:N` with `mcp:{server,tool,parent,priorUnknown?}` where
`parent` is the model's outer call ID. The approval service keys decisions by
workflow, step and call ID. These IDs differ from the activity IDs.

`run_finished.integrated` is optional. When available it reports the net
project diff as `{total,paths}` at finish. The count can exceed the sample of
up to 30 unique relative paths, each at most 240 characters. A parent directory
segment is excluded. Dots within a filename are preserved, including routes
such as `app/[...slug]/page.tsx`. These paths are display and history hints.
They grant no permission to read or edit files. Zero is distinct
from missing evidence. A successful tool call alone cannot establish
integration. Changes in temporary worktrees can be rejected or superseded.

`agent_usage {agent,instanceId,milestoneId:string|null,model:string|null,usage:{input,output,cost,cacheRead?,cacheWrite?}}`
carries one recorded attempt's usage delta, with the normal v/seq/ts/runId envelope. `milestoneId` attributes the delta to that milestone (including the Planner's progress checks); planning/reporting use null. Older journals may omit it.
New workflows include reported usage on failed attempts as well as successful requests and compaction. A charge without a usage report cannot be reconstructed. Streaming snapshots are excluded.
`agent_finished.usage` remains the invocation total. Usage events are not Activity or conversation rows.

`state.usage` is `{input,output,cost,tokens,calls,startedAt,byAgent,series}`. Tokens mean input + output.
`byAgent[agent]` contains `{input,output,cost,tokens,calls}`. Each cumulative series point is
`{ts,tokens,cost,byAgent:{[agent]:{tokens,cost}}}`. Above 120 points, odd-index points are removed
except the last. Per-instance `usagePending` sums reported deltas; finish folds only nonnegative
component-wise differences and clears pending. Legacy finishes with no deltas still contribute.
Run totals equal the sum of `agents[*].totals` throughout the fold.

Reasoning is NEVER written to this journal or state.json. A separate atomic `hive/live.json` holds
`{v:1,runId,updatedAt,instances:{[instanceId]:{agent,phase,thinking,thinkingCut,text,textCut,updatedAt}}}`.
Phase is `thinking|text|tool|idle`; each sanitised tail is at most 2000 characters, null if unseen,
reset at the next assistant message. Writes are trailing-edge throttled to 400 ms; terminal clearing
is immediate. Finished instances are removed; success, failure and abort clear the file to
`{v:1,runId:null,updatedAt:null,instances:{}}`. Missing, stale or terminal live data reads as that empty
object. This channel is ephemeral display data, not a replay or recovery source. Redaction is best effort.

## Own durable agent channels (outside Contract-v1 journal)

`agent_state` is a durable last-write-wins workflow checkpoint, not a new events.jsonl event: phases thinking, tool_call, waiting_approval, compaction_failed and done. Terminal workflow status overrides a stale phase after cancellation. The output stream contains attempt_start markers and text/thinking chunks; discard superseded step attempts on every marker. The history stream records canonical replace/append messages. Reasoning stays out of this journal/state; durable streams are sensitive local data.

HTTP SSE and approval routes, offset resume semantics and guards: [CONTROL.md](CONTROL.md) and [AGENT-ROUTES.md](../src/server/AGENT-ROUTES.md). Configured tool approvals default off in `ask`; external path requests follow the access rules above. Approval timeout defaults to 600 s, first matching workflow/step/call verdict wins. Denial/timeout returns a tool error to the model. These are not circuit-breaker HITL or Pipeline plan/delivery gates. SQLite at <hive>/dbos.sqlite is default; only DBOS_SYSTEM_DATABASE_URL / DBOS_DATABASE_URL select Postgres, never DATABASE_URL. Replay does not guarantee exactly-once external journal/filesystem side effects or automatic whole-run resume.

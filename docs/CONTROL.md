# Control API v1 - starting runs and answering the human from a UI

Extends Contract v1 (docs/EVENTS.md). Used by the web dashboard and the Tauri desktop app.
Die bisherigen unscoped Reads bleiben im Single-Modus erhalten; Registry-/Scoped-Routen und deren zusätzlicher GET-Zugriffsschutz sind in Abschnitt 8 beschrieben.

## 1. File-based human answers (the Hive stays the communication layer)

New `--on-breaker hive` policy for `scranton run` / `scranton demo` (any pause: breaker trip, [BLOCKED], agent infrastructure failure):
- The orchestrator emits `hitl_request` as today, atomically publishes `hive/human/request.json` as `{ "v":1, "runId":string, "requestSeq":number, "milestoneId":string|null, "title":string, "reason":string, "options":string[], "ts":"<ISO>" }`, then waits for `hive/human/response.json`, polling every 250 ms (no timeout). Copy `runId` and `requestSeq` from that file and choose a decision from `options`; the event journal is not needed to answer. The request is removed when waiting ends; successful orphan recovery removes a stale request left by a hard crash.
- Response file (written atomically: temp file + rename; anyone may write it - the server, a script, a human):
  `{ "v": 1, "runId": string, "requestSeq": number, "decision": "feedback" | "retry" | "skip" | "abort", "feedback"?: string, "ts": "<ISO>" }`
  `requestSeq` = the `seq` of the `hitl_request` being answered. `feedback` is required (non-empty, max 16000 chars) when decision is "feedback".
- The orchestrator accepts it only if runId and requestSeq match the open request and decision is one of that request's options; then it moves the file to `hive/human/archive/response-<runId>-<requestSeq>.json` and continues exactly as with a terminal answer (same events: `hitl_response`, resets, `hive_write(human->dwight, feedback)` ...). A non-matching or invalid file is moved to `hive/human/archive/rejected-<ts>.json` with a `log` warn.
- While waiting, transient EBUSY/EPERM/EACCES reads are retried rather than rejected; malformed JSON younger than 1 s is retried to allow an in-progress write to complete. Older malformed files are rejected.
- A stale response.json present when the request opens is rejected the same way (never auto-applied).
- `ask` with a TTY still prompts in the terminal; `hive` never prompts. Configuration: `onBreaker` / `SCRANTON_ON_BREAKER`, with flags > env > config > default `ask`.
- `ts` must be an ISO timestamp; `v` must be 1. Optional feedback must be a string of at most 16000 characters for every decision.

## 2. Stop request

`hive/control/stop.json` `{ "v": 1, "runId": string, "ts": "<ISO>" }`. While a run is active (including while an agent workflow runs and while waiting for a human) the orchestrator polls it every 250 ms; on a match it behaves like Ctrl+C (cancels active workflows and their tool process trees, `run_finished` aborted, exit 130) and deletes the file. Non-matching files are deleted with a `log` warn.

## 3. HTTP control routes (server)

Enabled only when the server is started with `control: { workspace, runner? }` (`startVisualizerServer({ ..., control: { workspace, runner } })`, CLI `scranton visualize --control` and `scranton app-server`). Ohne Steuerung sind Run-/HITL-/Chat-/Stop-POSTs im Single-Modus nicht verfügbar; `GET /api/control` liefert `{ "v": 1, "enabled": false }`. Die neuen Projekt-/Scoped-Reads stehen unabhängig davon bereit (Abschnitt 8). Registry-Betrieb per CLI aktiviert die Steuerung automatisch.

All control routes (including `GET /api/control`) require a loopback TCP peer (`req.socket.remoteAddress`: 127.0.0.0/8, ::1 or IPv4-mapped ::ffff:127.x.x.x) and a local Host header. A forged Host never authorizes a remote peer. The CLI refuses `visualize --control` with a non-loopback `--host` (exit 2); programmatic servers enforce peer checks even on wildcard binds. Request rules for every POST: the existing Host check; `Content-Type: application/json`; header `X-Scranton-Client: 1`; if an `Origin` header is present it must equal the server's own origin (`http://<allowed host>:<port>`); body <= 262144 bytes; otherwise 403/415/413. No CORS headers are ever sent. Control routes always require a local Host, even on a non-loopback programmatic bind. Origin compares against that allowed Host hostname and the actual listening port. Stop POSTs send `{}`.

- `GET /api/control` -> `{ "v": 1, "enabled": true, "workspace": string (default workspace, absolute), "scenarios": ["happy","flaky","breaker","blocked","changes_once","security_issues","question","progress"], "run": null | { "pid": number, "mode": "run" | "demo", "request": string, "workspace": string, "startedAt": "<ISO>", "runId": string | null, "exitCode": null }, "lastExit": null | { "mode", "request", "exitCode": number, "finishedAt": "<ISO>", "outputTail": string (last ~4 KB of the child's stdout+stderr, ANSI stripped) }, "pendingHuman": null | { "runId", "requestSeq", "milestoneId", "reason", "options": [] } }`
  (`pendingHuman` = the last `hitl_request` of the current run in events.jsonl with no later `hitl_response`, only while a child run is alive.)
- `POST /api/runs` `{ "request": string (1-32768 chars, required unless demo), "workspace"?: string (absolute; default = control workspace; created if missing), "demo"?: { "scenario": one of scenarios, "delayMs"?: 0-5000 }, "maxCycles"?: 1-50, "maxStalledCycles"?: 1-10, "milestoneTokenBudget"?: 0-20000000, "noPlan"?: boolean, "conversation"?: boolean, "lead"?: boolean, "permissions"?: "ask" | "auto" | "bypass" }` -> `202 { "ok": true, "pid" }`; `409 { "error" }` if a child run is alive; `400 { "error" }` on validation failure.
  Adaptive milestone cycles (additive v1): these three optional fields are integers. `maxCycles` is the failed-cycle safety cap (CLI `--max-cycles`, config `maxFailedCycles`, default 12), not a fixed three-try retry policy. `maxStalledCycles` is the consecutive stalled-cycle threshold (CLI `--max-stalled`, default 2). `milestoneTokenBudget` limits tokens from this milestone's invocations (CLI `--milestone-tokens`, default 500000; 0 disables the budget). Counts/token windows start over after human feedback or retry; a progress verdict resets the stall count. Invalid values return 400 before launch. While any milestone waits for a human, no new milestone starts; already running pipelines continue. See [EVENTS.md](EVENTS.md#adaptive-milestone-cycles-additive-v1) for progress verdicts and breaker causes.
  `permissions` selects Team access/tool approval policy (`ask` by default), independently of `sandbox`; invalid values return 400 before launch. It is forwarded as `--permissions` and recorded in `run_started.permissions`. CLI/config equivalents: `--permissions`, `SCRANTON_PERMISSIONS`, config `permissions` (flag > env > file > default). `ask` keeps configured tool approvals; `auto` grants them automatically; `bypass` skips them. Outside reads explicitly ordered by the human are automatically granted in `ask`; other reads require a click (`auto`/`bypass`: automatic). Outside writes require a click in `ask`/`auto`, and are automatic in `bypass`. Protected credentials always require a click and take precedence over the run's hive/Scranton data classification, which requires a click for reads and refuses writes. An ordinary parent folder can be granted without unlocking protected descendants. The home folder and filesystem/drive roots always require a click. Model-requested UNC or device paths are rejected before filesystem access; configured protected roots may be UNC. No mode overrides these exceptions or OS sandbox limits. On macOS/Linux, if the one bounded scan of a grant cannot finish, `request_access` reports that it is not added to the shell policy; file tools can still use it. Outside writes are not covered by undo. See [EVENTS.md](EVENTS.md#user-orders-and-path-access-additive-v1).
  The server spawns `process.execPath <repo>/bin/scranton.js run|demo ... --hive <hiveDir> --workspace <ws> --on-breaker hive` (argv array, never a shell; requests of at most 4000 chars as a single argv element after `--`; longer requests via `--request-file <hive>/control/request.json`), env inherited, cwd = repo root, stdout/stderr captured (tail kept for lastExit), windowsHide true.
- `POST /api/hitl` accepts `{ "decision", "feedback"?, "runId"?, "requestSeq"? }`. The desktop sends both identifiers from the question the user saw, even when confirmation takes several polls. Older clients can omit both. The server verifies the question against complete journal rows, stamps the response itself and returns `202 { "ok": true }` after writing `human/response.json`. A missing or replaced question, a mismatched pair or an already queued or consumed answer returns `409`. Invalid decisions return `400`. A journal read failure returns `503` without submitting a reply. Refresh before answering again.
  The runner moves an accepted answer to its run and sequence specific archive before recording the event. A lost or rejected answer leaves no receipt and can be retried while the same question remains open.
- `POST /api/runs/stop` -> writes hive/control/stop.json for the alive run's runId -> `202`; if the child has not exited 15 s later the server kills its process tree (Windows `taskkill /pid <pid> /T /F`). Repeated stop requests preserve the first kill deadline; server close may shorten it to 5 s. Heartbeat/stop polling ends on child exit, and any leftover stop.json belonging to that runId is removed. `409` if no run is alive.
- On server `close()` an alive child run is stopped the same way (stop file, then kill after 5 s) before close resolves.

HTML responses use a strict same-origin Content-Security-Policy (no inline scripts/styles, no objects, base URLs or framing), `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. The UI uses external scripts/styles and CSSOM style properties.

`runner` has the Node `spawn(executable, argv, options)` interface and returns a ChildProcess-compatible object (pid, stdout/stderr streams, error/close events).

### Voice dictation API

All `/api/voice/*` routes require a loopback TCP peer, a local Host header and `X-Scranton-Client: 1`. If `Origin` is present, it must match the server's own origin. The transcription route is an exception to the JSON content type and body limit above: it takes raw WAV audio with the limit below.

- `GET /api/voice/status` → `{ available, reason?, engine: { installed, version }, models: [{ id, label, bytes, installed, download?: { received, total, revision } }], model, language }`. `model` is the selected model ID. `language` is `auto`, `de` or `en`. `reason` is set when unavailable (e.g. `unsupported_platform`, `engine_missing`).
- `POST /api/voice/settings` with JSON `{ model?, language? }` → the same status object. Settings are persisted in `<data>/voice.json`.
- `POST /api/voice/models/:id/download` → `202`. Download progress is visible through the status route.
- `DELETE /api/voice/models/:id/download` → `204`. To cancel a particular transfer, send `If-Match: "<revision>"` using the UUID in the status response. A stale cancellation returns 412 and leaves a replacement transfer or installed model alone. Without the header the operation cancels the current download or removes the model.
- `POST /api/voice/transcribe?language=auto|de|en` takes an `audio/wav` body (16 kHz mono PCM16, at most 10 MB) and returns `{ text, language, durationMs, model }`.

A dictation session belongs to its current editor. Switching chats, hiding the page or removing the editor cancels capture and discards late results. The microphone stops before transcription. The bundled offline speech engine is available on supported Windows x64 builds only.

Status polling can reuse a previous model check. Before transcription, skipping a requested repair or confirming a revision-specific cancellation, Scranton checks the current model against the pinned size and SHA-256 digest. It streams the file and checks its identity again. This catches accidental corruption even when file timestamps stay the same. The speech engine opens the verified path separately, so a local writer could still change it after verification.

Transcription errors:

| Status | Meaning |
|---|---|
| 409 `model_missing` | No model installed. |
| 413 | Body too large. |
| 415 | Not a 16 kHz mono PCM16 WAV. |
| 503 `engine_unavailable` | No engine for this platform or engine not usable. |
| 429 `busy` | Only one transcription at a time. |

## 4. App server (used by the Tauri shell)

`scranton app-server [--port N (default 0)] [--data DIR | --hive DIR --workspace DIR]` starts the server with control enabled on 127.0.0.1, then prints exactly one line to stdout: `{"ready":true,"url":"http://127.0.0.1:<port>","pid":<pid>,"hive":"<abs>","workspace":"<abs>"}`. Die Ready-Felder `hive` und `workspace` sind auch im Registry-Modus nur die CLI-Konfigurationswerte, keine Auswahl eines Threads; Projekte/Chats über `/api/projects` abfragen. It exits cleanly (closing the server, stopping active child runs) on SIGINT/SIGTERM, on stdin EOF (the parent died) and on a line `quit` on stdin.

## 5. Desktop app (Tauri v2, `src-tauri/`)

- Bundles node.exe (sidecar) + the app files + production dependencies and Scranton runtime modules. No Node install needed on the target machine.
- Beim Start: `node <resources>/bin/scranton.js app-server --data <appData> --legacy-workspace <documents>/Scranton/workspace`; die Hülle liest die Ready-Zeile und navigiert zur URL. Legacy-Hive-Import nur durch Referenz, siehe Abschnitt 8. Beim Beenden schreibt sie `quit` nach stdin und beendet nach 5 s nötigenfalls den Prozessbaum.
- **Settings → Alerts** controls desktop notifications. In the native app the switch starts on and applies to this window. A reload retains a mute when session storage works. A new window or a new desktop launch starts with alerts enabled. Use system notification settings to keep Scranton quiet across launches. The bridge cannot confirm that a banner appeared. In a browser the user must opt in and the preference belongs to that origin. Only pressing the browser switch can request permission. The desktop layout file stores no notification permission.
- Alerts concern the selected chat while its window is in the background. Live Team events can signal a human decision or the end of a run. Newly opened tool and path requests can prompt a review. Pipeline can signal an observed transition from running to a plan or delivery gate. Opening history or an already waiting gate stays quiet. A blocked or missed alert does not affect the request, its deadline or its answer. Check Scranton for the current state.
- Alert titles and bodies use fixed text. They omit model output, command arguments, paths, prompts, reasons and run identifiers. A tool notice comes from the current approvals list, never a model instruction. The effective timeout and deadline identify requests opened since this chat was selected. Stale data, clock differences or suspended polling can suppress alerts. The client checks the selected run and pending card or gate again after the asynchronous permission check.
- Tray icon: Show / Hide, "Human needed" badge text in the tooltip, Quit.

### New project folder picker

In the desktop app, **New project → Browse...** uses the existing Tauri dialog plugin through `globalThis.__TAURI__.core.invoke('plugin:dialog|open', { options: { directory: true, multiple: false, title: 'Choose project folder' } })`; an optional `defaultPath` string may be included inside `options`. The result is one absolute path string or `null` on cancellation. Selection only fills the editable workspace field; cancellation leaves it unchanged. Creating the project still submits the existing `POST /api/projects`, whose workspace validation (§8) remains authoritative. Empty workspace retains the default-project-folder behavior.

A plain browser has no native picker: enter an absolute path manually. There is no HTTP endpoint for host dialogs or server filesystem browsing.

The separate `dashboard-folder-picker` capability grants only `dialog:allow-open`, only to window `main` on `http://127.0.0.1:*` and `http://localhost:*`, with local content disabled. No dialog default/save/message, filesystem or shell permissions are granted. In the installed dialog plugin 2.8.4, `allow-open` has no option-level scope: it can open file as well as directory dialogs; `directory:true` is a UI request, not an ACL restriction. The plugin updates its internal selected-path scopes, but this capability exposes no filesystem commands. The bridge and response shape are verified against the installed plugin's `src/commands.rs` (`OpenDialogOptions`, `OpenResponse`, `open`) and `permissions/autogenerated/commands/open.toml`.

## 6. Parallel execution, direct chat and durable ownership (additive)

The existing security checks and 262144-byte JSON body limit apply to these additions.

- `POST /api/runs` additionally accepts `maxParallel` (1–32), `sandbox` (`scranton` default, `docker`, `host`), `sandboxImage` (Docker), `sandboxNetwork` (`allow` default, `none`; `bridge` alias), `trustedHost`, and `approvals:{tools:string[],timeoutSeconds?:number}`. Explicit host requires trust; trust conflicts with another explicit sandbox. Forward to the matching CLI flags. Default: 3 pipelines, private worktrees, own OS sandbox, no tool approvals (timeout 600 seconds when enabled). Docker is tool-only, no automatic image pull/build or host fallback. Demo uses the scripted provider and simulated host execution.
- `GET /api/control` adds `defaults.execution`, `instances` (current matching run's state instances, otherwise `{}`), `recoveryRequired` and `orphan: null | {runId,startedAt,owner,heartbeatAt,stopRequestedAt,recoveryError}`. `lastExit` includes `runId` and `startedAt` for explicit correlation. When the matching saved state is terminal, optional `lastExit.finishedSeq` gives its last event number. Clients behind that position wait for the journal to show the result before reporting an interruption. No automatic orphan resumption is promised.
- `POST /api/chat` body `{ "runId": string, "to": string, "text": string }` requires the active matching run and a known nonterminal exact instance ID. Human text must be nonblank and at most 16000 characters; recipient syntax is a lowercase letter followed by up to 63 lowercase letters/digits/hyphens. Unknown/terminal recipients and inactive/mismatched runs return 409; invalid inputs return 400; a queue of 1000 command files returns 429.
- Accepted chat returns `202 { "ok": true, "id": "<uuid>", "delivery": "queued" }`. It atomically writes `hive/control/chat/<id>.json` with `{v:1,id,runId,from:"human",to,text,ts}`. The orchestrator consumes this command and publishes `chat_message`/`chat_delivery`; HTTP acceptance must never be described as delivery. Sender identity is not supplied by the client. There is no standalone CLI `message` command.
- `agent_chat({to,text})` is an own tool. The runner authenticates sender/run and the router addresses exact instances. `queued` is not sent; `delivered` confirms durable steering-queue acceptance, not model consumption; `rejected` is definitive, `unknown` is uncertain and must not be automatically resent. The tool callback has a 10-second acknowledgement deadline. No Pi extension or RPC transport is involved.
- Human questions are serialized: only the head request can be answered through `human/response.json`; already running independent pipelines may continue, but no new milestone starts while any milestone waits for a human decision. Scheduling resumes immediately after the decision. Clients must use the current pending request, not answer a queued request speculatively. Stop/abort applies to every active pipeline.

The durable lease is **`hive/control/owner.json`**, not `lease.json`. Server-launched run and demo processes receive a generated `SCRANTON_RUN_ID`, piped stdin/stdout/stderr plus a Node IPC channel, `SCRANTON_PARENT_GUARD=1` and the lease token in `SCRANTON_RUN_LEASE`. Before CLI parsing/configuration, `registerParentStartup` registers the startup protocol. All pre-work exits send token-authenticated `scranton-startup-refused`; before work the CLI awaits `scranton-startup-begun`, and `guardParent` sends `scranton-guard-registered`. After child close, the server can release a pre-work lease only for a matching refusal with no begun/guard registration (spawn failure before a PID is also safe to release). Missing/ambiguous registration retains ownership. Stdin EOF/error/close or lost heartbeat aborts the guarded run; IPC carries startup lifecycle messages, not chat. Standalone Hive writers also acquire ownership. Cleanup must finish before ownership is released; unresolved cleanup deliberately blocks a second run, including after a server restart. Stop can queue a stop file for an orphan's run ID without blindly killing an old stored PID. The owning CLI/demo process atomically writes `control/heartbeat.json` `{v:1,runId,instance,pid,at:"<ISO>"}` immediately and every 5 s, including human waits; clean lease release removes it. This is separate from the server-to-child stdin watchdog. If cleanup remains unresolved, the CLI stops heartbeating and rewrites the heartbeat with `cleanup:"unresolved"` and `reason:string`; this always means `unknown`, even for a dead PID, with `orphan.recoveryError` = `Cleanup of this run could not be verified: <reason>`. Automatic recovery never releases it. If the initial heartbeat write fails, the CLI releases its newly acquired lease. A live PID with a recent matching heartbeat indicates a live worker. A worker also holds `control/.running.sqlite` while it owns execution, including a process suspension. A held lock prevents release even after the heartbeat ages. Without that lock a missing or stale heartbeat alone proves neither life nor death. A matching PID confirmed absent with no active lock can establish `gone`. A foreign host or an unverifiable lock cannot authorize automatic recovery.

The control snapshot includes `run.revision` for the active worker and `orphan.revision` for the observed orphan. Both are opaque, 64-digit lowercase hex values. The dashboard sends the value from the reviewed state as `If-Match: "<revision>"` on Stop, Release, chat messages and human answers. A changed owner or observed state can produce 412 even if the run ID was reused. Reload before trying again. An absent run, completed question or invalid recipient may also produce 409. Older clients without the header lack the additional revision check. The private lease token is never a request header.

A server automatically recovers a `gone` orphan only for a local or legacy owner and only when cleanup is verified (no Docker usage, or all matching containers confirmed removed). The CLI's next `run` additionally requires the recorded host to be absent (legacy) or equal to this hostname and the matching heartbeat to be older than 30 s; these conditions are rechecked after asynchronous cleanup. Fresh, foreign-host, missing or invalid heartbeat evidence keeps ownership and reports the observed process state, heartbeat age and host: wait and retry, or use `scranton recover ... --confirm-stopped` only after independently making sure nothing of that run is still running. For a lease with `mode:"undo"`, these same owner-evidence rules apply, but recovery only removes the lease and heartbeat: it never opens, archives or writes a run journal/state/directory, and leaves restore-point `undoPending` bookkeeping intact for the next undo. Both paths use `recoverOrphan` (the same Docker cleanup verification; neither independently enumerates surviving host-agent processes), with summary `Interrupted: the run's process ended without finishing`. It removes matching Scranton Docker containers using run labels (legacy containers require an exact recorded worktree mount), clears the pending human question through normal aborted completion, and writes `run_finished {status:"aborted",summary}` through the event recorder. The journal/state remain current and are archived normally when the next run starts. Ownership, heartbeat and stop files are removed only after successful recovery. Unreachable Docker or unverified removal retains the lease and exposes the reason in `orphan.recoveryError`, even if `run_finished` already exists. Worktrees/sessions remain available for diagnosis. Recovery runs in the background per chat; other chats do not wait for its Docker calls. Registry discovery runs at startup and when aggregate reads are due, normally at most once per second after a complete scan. A scoped control request checks its own chat. Removal and admission read current ownership independently. A competing recovery causes a one-second delay. Automatic cleanup that cannot verify Docker retries on later checks after 5, 10, 20, 40 and then 60 seconds. Any change of owner clears that delay. Broken journals still require investigation. Each recovery holds the OS lock on `control/.recovery.sqlite` across cleanup and rechecks ownership before writing a terminal outcome. Legacy `recovery.lock` markers are reclaimed when empty, left by a dead local PID or over five minutes old. The current process refreshes its marker during cleanup for older clients. The gate prevents another current client stealing a live recovery even if its marker is lost or expires. If the journal contains no events for this run, recovery archives the previous journal through the normal start path and emits `run_started` from the lease's request/workspace with `roles:[]`, followed by `run_finished`. Mixed matching-run journals or invalid sequences still fail closed.

CLI: `scranton recover [--hive DIR | --data DIR --project ID --chat ID] [--confirm-stopped]` inspects ownership and, without confirmation, recovers only a gone owner with a stale matching heartbeat (>30 s), absent/matching host and verified cleanup. Registry selection uses the same default data directory as `projects`; it never creates a chat and rejects Pipeline chats. Unknown ownership or unverified cleanup requires `--confirm-stopped`, only after independently confirming all prior processes/containers have stopped. Alive owners are never released. Success/no owner: exit 0; refusal/recovery failure: 1; usage: 2. Automatic recovery records `Interrupted: the run's process ended without finishing`; confirmed manual recovery records `Released by the user`. Successful recovery removes stale `human/request.json` as well as stop/lease/heartbeat files.

`POST /api/runs/release` takes only `{runId}` with the same loopback/Host/client/origin/JSON/262144-byte protections as Stop. No orphan or mismatched run ID returns 409 `{error}`; an `alive` owner returns 409 `{error:"The run is still running. Request a stop instead."}`. Otherwise the same recovery records summary `Released by the user`, returning 200 `{ok:true,warnings:string[]}`. During automatic recovery it returns 409 `{error:"Recovery is already in progress. Try again in a moment."}`. Conflict responses never set `recoveryError`; that field comes only from recovery attempts and clears on success or orphan replacement. For explicit manual Release only, unreachable Docker does not block release and adds exactly `Docker is not reachable; containers of this run could not be checked` to `warnings`; removal errors also become warnings. Warnings are appended to a newly emitted finish summary; if a finish already exists, it is preserved and warnings are still returned in the HTTP response. Other recovery/ownership failures retain the lease. No stored PID is killed. For `unknown`, release only after independently confirming the run has stopped: releasing an actually live unknown owner allows two runs to share the chat. Age alone is not authorization.

Docker is an explicit prerequisite, with no automatic image build/pull or silent host fallback. Trusted-host is not OS isolation and bridge is not blocked egress. See [ISOLATION.md](ISOLATION.md). The published DAG is immutable: dynamic replanning is unsupported and effective `maxReplans` is 0 (nonzero configuration warns). Shared isolation requires one host pipeline; shared+Docker is rejected and shared instance worktree metadata is null. Deterministic API/protocol tests do not establish real Docker/model behavior or native lifecycle correctness; validate those separately against the release artifact.

Ownership changes use a short OS lock on `control/.ownership.sqlite` per Hive. The empty file stays in place. On filesystems with hard links the writer syncs a private staging record and links it exclusively to `owner.json`. On filesystems without that support it must use exclusive creation, where an interrupted write can still require manual recovery. A heartbeat has an instance ID in addition to the run ID because a Pipeline run can have several successive owners. A heartbeat with a mismatched instance cannot authorize recovery. Older heartbeats without an instance retain their original semantics. Retirement removes the owner first. Unreferenced temporary files are inert, never ownership.

A registered Pipeline invocation seeds its heartbeat before publishing the lease. A live local desktop or CLI owner sees cancellation through the same empty `cancel.requested` marker as Python. A second window can signal it without starting a second engine. A final check and release share the registry lock. When an invocation needs to finish a deferred cancellation, the lease stays held while Python cleans up. Status reads report `live`, `cancelling` and any `cancelError` separately from launch errors. A failed cleanup requires an explicit retry. Opening the run or listing the project can pick up an interrupted request after a restart. Unverified ownership prevents takeover and the saved status stays readable.

The supervisor waits for a reserved launch to release the chat or hand ownership to a monitored child before shutdown returns. It tracks cleanup through that handoff. A new live attempt hides the last launch error while retaining its record on disk. A peer can identify an active local owner even while the engine is publishing a waiting gate. If cancellation still returns a valid nonterminal status, the supervisor backs off from 150 ms to at most 4.8 s between calls within a two-minute budget. A protocol error or a failed command ends the attempt early.

### Unreadable owner record

An empty or corrupt `control/owner.json` cannot be recovered with `--confirm-stopped`: the run identity/token is unverifiable. Stop every server/CLI using this hive, independently verify that its agent processes and containers have stopped, and preserve a copy of the hive for diagnosis. Only then manually move `control/owner.json` and `control/heartbeat.json` out of the hive to a backup location. Do not change events, state, run archives or restore-point manifests. Restart the server/CLI; an interrupted undo can then be retried. Never infer safety from a stored PID or age alone.

## 7. Anmeldung, API-Keys, eigene Provider und Modelle

Diese Routen sind nur mit aktivierter Steuerung verfügbar; ohne sie oder bei falscher HTTP-Methode antworten sie mit 404. Auch alle drei GETs verlangen Loopback-Peer, lokalen Host, `X-Scranton-Client: 1` und bei vorhandenem `Origin` den exakten Server-Ursprung. POSTs verlangen zusätzlich ein JSON-Objekt und höchstens 262144 Bytes. Fehlerantworten: `{ "error": string }`.

| Route | Anfrage | Erfolg |
|---|---|---|
| `GET /api/auth` | kein Body | `200 { accounts: Account[], login: LoginSession \| null }` |
| `POST /api/auth/login` | `{ provider: "anthropic" \| "openai" \| "google-antigravity" }` | `202 { id: string }` |
| `POST /api/auth/login/input` | `{ id: string, value: string }` | `202 { ok: true }` |
| `POST /api/auth/login/open` | `{ id: string }` | `202 { ok: true }` |
| `POST /api/auth/login/cancel` | `{ id: string }` | `202 { ok: true }` |
| `POST /api/auth/logout` | `{ provider: string }` | `202 { ok: true }` |
| `GET /api/auth/providers` | kein Body | `200 { providers: { id: string; label: string; methods: AuthMethod[] }[] }` |
| `POST /api/auth/key` | `{ provider: string, key: string }` | `202 { ok: true }` |
| `POST /api/providers/discover` | `{ baseUrl: string, api: Api, key: string }` | `200 { models: DiscoveredModel[] }` |
| `POST /api/providers` | `{ id: string, label?: string, baseUrl: string, api: Api, models: CustomModel[], key: string }` | `202 { ok: true }` |
| `POST /api/providers/remove` | `{ id: string }` | `202 { ok: true }` |
| `GET /api/models` | kein Body | `200 { providers: Provider[] }` |

Formen (TypeScript-Notation; `?` bedeutet optional, kein Tokenwert wird zurückgegeben):

```ts
type AuthMethod = "oauth" | "api_key";
type Api = "openai-completions" | "openai-responses" | "anthropic-messages";
type DiscoveredModel = { id: string; contextWindow?: number; maxTokens?: number };
type CustomModel = DiscoveredModel & { reasoning?: boolean; input?: ("text" | "image")[] };
type Account = {
  id: string;
  label: string; // u. a. "Claude (Pro/Max)", "ChatGPT", "Google Antigravity", "Gemini"
  methods: AuthMethod[];
  custom?: boolean;
  baseUrl?: string;
  api?: Api;
  status: "signed_in" | "signed_out" | "expired" | "error";
  kind: "oauth" | "api_key" | null;
  expiresAt?: string; // ISO: access-token expiry, not subscription expiry
  renewsOnUse?: boolean;
  renewFailedAt?: string; // ISO: observed failed renewal
  detail?: string;
};
type LoginSession = {
  id: string; // UUID
  provider: "anthropic" | "openai" | "google-antigravity";
  state: "starting" | "waiting_browser" | "waiting_code" | "completing"
    | "done" | "failed" | "cancelled";
  startedAt: string; // ISO
  authUrl?: string;
  userCode?: string;
  verificationUri?: string;
  message?: string;
  error?: string;
};
type Provider = {
  id: string;
  label: string;
  signedIn: boolean;
  models: { id: string; name: string; reasoning?: boolean; contextWindow?: number }[];
};
```

`/api/auth` returns safe account/login snapshots, then explicitly starts background renewal. Renewable expired access remains signed_in with renewsOnUse; only permanent refresh rejection marks expired. Built-ins: anthropic (Claude OAuth/key), openai (ChatGPT OAuth/key), google (Gemini key), google-antigravity (OAuth). Antigravity and Gemini records are independent. The catalogue is Scranton-owned; see `.enma/auth-contract.md`.

`POST /api/auth/key` stores a literal key in Scranton credentials. Keys are trimmed, nonempty, at most 4096 characters, without embedded whitespace/controls or !/$ prefixes. Stored credentials win over environment values; malformed records block ambient fallback. Logout removes the stored record, not environment keys. Concurrent operations may return 409.

### Eigene Provider und Discovery

Die vier neuen POSTs (`/api/auth/key`, `/api/providers`, `/api/providers/discover`, `/api/providers/remove`) weisen zusätzliche Body-Felder mit 400 ab. `api` muss einer der oben genannten API-Typen sein. Basis-URLs verlangen HTTPS (HTTP nur für `localhost`, `127.0.0.1`, `[::1]`), ohne Zugangsdaten, Query oder Fragment; abschließende Slashes werden entfernt. Schlüssel dürfen nicht Teil der Provider-Metadaten sein.

- **Discovery:** Der Server fragt `<baseUrl>/models` mit `Authorization: Bearer <key>` ab. Nur Weiterleitungen desselben Ursprungs (Schema, Host, Port) sind erlaubt, höchstens drei; Zeitlimit 10 s einschließlich Body, Antwort maximal 1 MiB. Erwartet wird `{ data: [{ id, contextWindow?, maxTokens? }] }` mit höchstens 256 Einträgen. Zurück kommen nur IDs und vorhandene positive ganzzahlige Tokenlimits, niemals Keys oder die rohe Provider-Antwort. Beispiel: `https://api.abliteration.ai/v1` → `/v1/models`. Discovery speichert nichts und wird beim Hinzufügen deklarierter Modelle nicht automatisch ausgeführt.
- **Add:** validate ID, label, HTTPS/loopback baseUrl, API and 1–256 model declarations using `.enma/auth-contract.md`. Commit definition and literal key atomically in the own store; metadata never includes keys. Existing IDs conflict (409).
- **Remove:** remove only an own declared provider and its credential/renewal record; unknown or unmanaged IDs conflict. Imported definitions are Scranton-managed copies, never edits to their Pi originals.

Zugangsdaten und eigene Provider liegen in Scrantons eigenem `store.json`: Windows `%APPDATA%\dev.scranton.desktop\credentials`, macOS `~/Library/Application Support/dev.scranton.desktop/credentials`, Linux `$XDG_DATA_HOME/dev.scranton.desktop/credentials` (Standard `~/.local/share/dev.scranton.desktop/credentials`). `SCRANTON_CREDENTIALS_DIR` überschreibt das Verzeichnis. Beim ersten Initialisieren werden Pi-Logins und Provider einmalig aus `PI_CODING_AGENT_DIR` bzw. `~/.pi/agent` importiert; vorhandene Scranton-Einträge gewinnen. Danach liest oder schreibt Scranton dieses Pi-Profil nicht mehr. Wenn Scranton importierte Tokens erneuert, müssen Pi-CLI-Nutzer sich gegebenenfalls in Pi erneut anmelden. Der Store ist private App-Datenablage, kein verschlüsselter OS-Schlüsselbund.

Fehler für diese Erweiterungen: 400 bei Validierung, 409 bei Konflikten/unverwalteten oder extern geänderten Einträgen/defekter Provider-Konfiguration, 502 bei fehlgeschlagener Discovery; interne Fehler liefern bereinigte 500-Antworten. Die allgemeinen 403/413/415-Regeln gelten weiterhin. Ein angezeigter Key-Status bestätigt keinen erfolgreichen Provider-Request.

### Modellwahl und OAuth-Lifecycle

`/api/models` joins signed-in account metadata with the own LLM catalogue and custom declarations, without refresh/network discovery. Catalogue presence does not establish model entitlement. Validated login URLs only may open in the system browser; never open a client-supplied URL.

**Google Antigravity** uses the own credential adapter, PKCE and state validation, callback `http://localhost:51121/oauth-callback`; complete redirect URL required. Project discovery is real, no invented project. Own LLM client handles inference on the host in every sandbox mode. No extension registration or inference broker. No entitlement/quota guarantee.

One login per auth service, ten-minute timeout. Input is 1–4096 characters; wrong session/state returns 409. Claude manual input requires code#state or a complete state-matching URL; ChatGPT requires the complete callback URL. Logout changes only the selected own-store record, not environment keys. UI polls active login; saved credentials win late cancellation.

`POST /api/auth/login/open` accepts only the session ID, never a URL. It reopens the active session's stored, validated sign-in URL; missing/stale/terminal sessions or sessions without a URL return 409, extra fields return 400. Browser launches are limited to one per 2 seconds per auth service (including the initial automatic launch); earlier retries return 429. Spawn failures return a sanitized 500. The same control POST hardening applies. Browser openers are detached and unref'd: successful spawn, not browser exit, completes opening. Login cancellation, timeout and server close never wait for the opener. Once Scranton completes credential persistence successfully, a late cancellation cannot replace `done` with `cancelled`.

Credentials, refresh and LLM inference remain on the host. Docker runs only tool subprocesses; no token/key projection, model restriction or Antigravity broker. Both run routes validate per-run models against the signed-in own catalogue and apply model/thinking overrides in every Team sandbox mode. Unconfigured roles use Automatic; see `.enma/agent-stream-contract.md`.

`POST /api/runs` akzeptiert zusätzlich optional:

```ts
models?: {
  michael?: { provider: string; model: string; thinking?: Thinking };
  dwight?:  { provider: string; model: string; thinking?: Thinking };
  angela?:  { provider: string; model: string; thinking?: Thinking };
};
type Thinking = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
```

Provider and exact model ID must exist together in the signed-in catalogue in all Team sandbox modes. Unknown roles/extra fields/invalid Thinking produce 400 before launch. Omitted roles keep agent defaults; absent defaults use Automatic. Valid overrides become role environment values for that run, not config writes. Demo remains scripted and sends no model choice.

There is no Team Docker inference broker: all provider calls remain host-side. Container network policy governs tools only. Pipeline uses the check/setup sandbox described below; its model calls and completion bridge also remain on the host.

Offline tests do not prove live OAuth acceptance, subscription entitlements, native macOS/Linux isolation or installed desktop lifecycle. Historical broker tests do not apply to the new tool-only executor. Verify these separately at release.

## 8. Projekte, Chat-Threads und Run-Historie

Dieser Abschnitt ergänzt die bestehenden Single-Hive-Routen und beschreibt die Registry-Implementierung (`projects.js`, `registry-router.js`, `thread.js`). Ein Thread ist ein eigener Hive; `/chat` bleibt dagegen der direkte Instanz-Chat eines aktiven Runs.

### Modi und Zugriffsschutz

- **Registry:** `visualize --data DIR` oder `app-server --data DIR` (alternativ `SCRANTON_DATA`, Konfiguration `dataDir`). Die CLI aktiviert dabei die Steuerung auch ohne `--control`. `maxConcurrentRuns` / `SCRANTON_MAX_RUNS` begrenzt aktive Runs über alle registrierten Chats (Standard 4), unabhängig von `execution.maxParallel` pro Run. Verbliebene Leases zählen als belegt.
- **Single:** ohne Datenverzeichnis bleiben `--hive`/`--workspace` und die unscoped Routen bestehen. Die Projekt-API zeigt ein implizites Projekt `default` und einen Chat `default`; Verwaltungs-POSTs liefern `409 {error:"single_mode"}`. Dies betrifft auch Rename. Scoped Reads funktionieren auch ohne aktivierte Steuerung; Run-/Chat-/HITL-/Stop-POSTs benötigen einen Controller.
- **Alle** Registry-/Projekt-/Scoped-Routen, einschließlich GETs und SSE, verlangen Loopback-Peer, lokalen Host, `X-Scranton-Client: 1` und bei vorhandenem `Origin` den exakten Server-Ursprung. Das gilt im Registry-Modus auch für die unscoped Aliase `/events`, `/api/state`, `/api/runs`, `/api/chat`, `/api/hitl`, `/api/stop`, `/api/runs/stop`, `/api/control`. POSTs verlangen ein JSON-Objekt, `Content-Type: application/json` und maximal 262144 Byte. Keine CORS-Freigabe.
- Im Single-Modus bleiben die unscoped Reads `/events` und `/api/state` sowie `GET /api/control` bei ihren bisherigen Regeln; die neuen Scoped-Routen verlangen dagegen den Client-Header. Die UI verwendet für Scoped-SSE **fetch mit lesbarem Response-Stream** und Client-Header statt `EventSource`, das keine benutzerdefinierten Header senden kann. SSE-Framing, Replay ab Dateianfang und Deduplizierung nach Run-ID/Sequenz bleiben gleich.

Fehlerantworten dieser API sind `{error:string}`; die Zeichenfolge ist kein zusätzliches `code`-Feld. Ein vom äußeren HTTP-Hostfilter abgewiesener Request kann stattdessen die Textantwort `Forbidden` erhalten.

### Datenformen und Projekt-/Chat-Verwaltung

TypeScript-Notation; Zeitangaben sind ISO-Strings, IDs sind servergeneriert:

```ts
type Project = { id: string; name: string; workspace: string; createdAt: string };
type Chat = {
  id: string; projectId: string; title: string; hiveDir: string;
  createdAt: string; updatedAt: string;
};
type ChatSummary = {
  id: string; title: string;
  status: "idle" | "running" | "needs_human" | "done" | "failed" | "stopped" | "error";
  error?: string; engine?: "pipeline" | "task"; mixed?: true;
  updatedAt: string | null; runs: number; // Anzahl, kein Array
};
type ProjectsResponse = {
  mode: "registry" | "single"; maxConcurrentRuns: number; running: number;
  projectsRoot?: string; // Registry: absolute default parent folder for newly created projects
  projects: (Project & { chats: ChatSummary[] })[];
  tasks?: { id: "tasks"; chats: (ChatSummary & { engine: "task" })[] }; // Registry only; see "Task chats" below
};
```

Im Single-Modus hat das implizite Projekt nur `{id:"default",name:"Default",workspace,chats}` (kein `createdAt`); der implizite Chat heißt `Default`. Chatstatus: offene menschliche Frage → `needs_human`; lebender Run oder Recovery-Lease → `running`; frühere Ergebnisse `success`/`partial`/`finished` → `done`, `aborted` → `stopped`, `failed` → `failed`, sonst `idle`. Ohne Controller kann Single-Status nur aus der Historie abgeleitet werden.

| Route | JSON-Anfrage | Erfolg |
|---|---|---|
| `GET /api/projects` | kein Body | `200 ProjectsResponse` |
| `POST /api/projects` | `{name:string, workspace?:string, create?:boolean}` | `201 {project:Project}` |
| `POST /api/projects/rename` | `{id:string, name:string}` | `200 {project:Project}` |
| `POST /api/projects/remove` | `{id:string, deleteHistory?:boolean}` | `200 {ok:true, cleanupWarning?:string}` |
| `POST /api/projects/:p/chats` | `{title?:string}` | `201 {chat:Chat}` |
| `POST /api/projects/:p/chats/rename` | `{id:string, title:string}` | `200 {chat:Chat}` |
| `POST /api/projects/:p/chats/remove` | `{id:string}` | `200 {ok:true, cleanupWarning?:string}` |

Es gibt keine separate `GET /api/projects/:p/chats`-Route: Chatlisten stehen in `GET /api/projects`. Nicht unterstützte Methoden/Routen liefern 404. Zusätzliche Body-Felder der Verwaltungs-POSTs liefern 400. Namen/Titel müssen nichtleer sein, höchstens 120 Zeichen vor dem Trimmen und ohne Steuerzeichen. Chat-Titel standardmäßig `New chat`; beim ersten servergestarteten Run mit diesem Titel wird er durch die ersten 60 Zeichen der Anfrage ersetzt. Die CLI legt neue Threads direkt mit diesem Zielausschnitt an. IDs entsprechen `^[a-z0-9][a-z0-9-]{0,39}$`; reservierte Gerätenamen wie `con` oder `nul` werden bei ID-Validierung abgewiesen.

`workspace` muss in der HTTP-API absolut sein und ein Verzeichnis bezeichnen. Ohne Pfad wird `<Benutzerprofil>/Documents/Scranton/projects/<id>` angelegt; `create:true` erlaubt einen fehlenden expliziten Ordner. Gespeichert wird der reale Pfad, unter Windows erfolgt der Duplikatvergleich ohne Groß-/Kleinschreibung. Datenverzeichnis und dessen Unterordner, Laufwerkswurzel, Benutzerprofilwurzel sowie Windows-Systemverzeichnis und dessen Unterordner sind als Workspace verboten. Defekte Metadaten werden nicht überschrieben; atomare Schreibvorgänge laufen unter einem Registry-Lock.

Project removal unregisters the workspace. With `deleteHistory:true`, the server also removes the private project directory, verified Team isolation storage and eligible Pipeline workspaces. Chat removal unlinks `chat.json` and cleans private isolation, Pipeline storage and the task work folder where applicable. It retains Team journals and externally referenced Hives. User project files remain in place. A live or ambiguous owner prevents removal. An update reservation also blocks removal. Accepted cleanups drain at shutdown.

Before removing a project or chat, the server walks chats and runs in short slices. It checks again under the registry lock. The chat and run sets, active owners, leases, launch and run records, allocation slots and target identities must still agree. Before publication Scranton compares the contents of launch, run and allocation records, lists the relevant slots again and verifies the marker and sibling proof for eligible workspaces. This detects equal-length changes to those records and proofs even when the timestamps stay the same. Only this request can reuse a previously read chat or terminal status. Reuse requires an unchanged regular file with one link, matching device, inode, mode, size and nanosecond creation, change and modification times. Files changed within two seconds of the first observation are always reread. A failed launch without a status never authorizes workspace deletion.

Project unregistration or chat metadata unlink commits the change. Validation failures before commit preserve registered storage. Cleanup claims each entry by renaming it to a random sibling. Scranton keeps old or unverified Pipeline folders and reports the incomplete cleanup. For a verified folder it checks the private allocation against the directory identity, marker and any required sibling proof. An interrupted engine cleanup can also leave a previously claimed folder, which is checked against its allocation. A serial worker checks identities again before recursive deletion.

Only the built-in private Pipeline area inside the forbidden data directory permits claims without the registry lock, after the corresponding history has been detached. The desktop claims custom locations in short batches. Each batch reacquires the lock, checks the current project folders including nested paths and rechecks ownership before renaming. A conflicting new registration keeps its folder. A failed isolation claim does not block unrelated workspaces.

A post-commit cleanup failure returns success with `cleanupWarning`. A private `<data>/.removals/<id>.json` records intended source and detached names, filesystem identities and any verified marker and proof fingerprints. It can survive an interrupted operation at any stage. It never authorizes deletion or restoration. Cleanup uses only in-memory candidates from this invocation. This process-crash protocol assumes a cooperating local filesystem. It does not cover sudden power loss or a hostile writer swapping directory entries between validation and a filesystem call.

A Registry project chat accepts both Team starts at `/runs` and Pipeline starts at `/pipeline/runs`. The chat summary identifies the latest engine and includes `mixed:true` after a switch. Its run count covers both histories. Each engine keeps its original run IDs, detail routes and approval protocol. A live run, pending Pipeline decision or suspended Pipeline run must be resolved before another run can start in that chat.

### Scoped-Routen

Präfix `P = /api/projects/:p/chats/:c`; IDs aus der Registry übernehmen. Derselbe Präfix ist im Single-Modus mit `default/default` verfügbar. Die Projektbindung verhindert, dass ein Registry-Run per Body in einen anderen Workspace umgeleitet wird.

| Route | Anfrage | Erfolg |
|---|---|---|
| `GET P/events` | kein Body; SSE | `200 text/event-stream`, aktuelle vollständige Eventzeilen, danach Live-Stream |
| `GET P/state` | kein Body | `200` aktuelles `state.json`, anfangs `{v:1,status:"idle"}` |
| `GET P/control` | kein Body | `200` Single-Chat-Control-Snapshot (unten) |
| `GET P/runs` | kein Body | `200 {runs:RunSummary[]}` |
| `GET P/runs/:runId/events` | kein Body | `200 {events:object[]}` aus dem Archiv |
| `POST P/runs` | derselbe Run-Body wie `/api/runs` (§3, §6, §7) | `202 {ok:true,pid:number}` |
| `POST P/chat` | `{runId:string,to:string,text:string}` | `202 {ok:true,id:string,delivery:"queued"}` |
| `POST P/hitl` | `{decision,feedback?}` | `202 {ok:true}` |
| `POST P/stop` oder `POST P/runs/stop` | `{}` | `202 {ok:true}` |
| `POST P/release` oder `POST P/runs/release` | `{runId:string}` | `200 {ok:true,warnings:string[]}` (§6) |

Run-Body vollständig: `{request?,workspace?,demo?,maxCycles?,maxStalledCycles?,milestoneTokenBudget?,noPlan?,maxParallel?,sandbox?,sandboxImage?,sandboxNetwork?,trustedHost?,models?,conversation?,lead?,permissions?}` mit den bereits oben definierten Typen/Grenzen. Registry-`workspace` darf, falls gesetzt, nur der Projekt-Workspace sein; andernfalls `400 {error:"Workspace belongs to the project"}`. `request` ist außer bei Demo erforderlich. Andere Chats desselben Projekts dürfen parallel starten, nicht aber derselbe Chat. HTTP-202 bestätigt den Start/Spool-Auftrag, nicht den erfolgreichen Abschluss oder die Nachrichtenzustellung.

Der aktivierte Chat-Control-Snapshot enthält exakt diese Top-Level-Felder (Definitionen für Run/HITL/Execution/Instanzen wie oben bzw. in EVENTS.md):

```ts
type ChatControl = {
  v: 1; enabled: true; workspace: string; scenarios: string[];
  run: null | {
    mode: "run" | "demo"; request: string; workspace: string; startedAt: string;
    runId: string; exitCode: null; pid?: number; starting?: true;
  };
  lastExit: null | {
    runId: string; startedAt: string; mode: "run" | "demo"; request: string;
    exitCode: number; finishedAt: string; outputTail: string;
  };
  pendingHuman: null | {
    runId: string; requestSeq: number; milestoneId: string | null;
    reason: string; options: string[];
  };
  defaults: { execution: object | null; configurationError: string | null };
  instances: object; sessions: object; chatAck: unknown | null;
  recoveryRequired: boolean;
  orphan: null | {
    runId: string | null; startedAt: string | null;
    owner: "alive" | "gone" | "unknown";
    heartbeatAt: string | null; stopRequestedAt: string | null; recoveryError: string | null;
  };
};
```

`instances`, `sessions` und `chatAck` stammen nur aus dem zum aktiven Kindprozess passenden State; fehlend sind sie `{}`, `{}`, `null`. Ohne Controller liefert `GET P/control` im Single-Modus `{v:1,enabled:false}`. Ein Orphan kann über Stop einen Stop-Auftrag erhalten, aber der Server beendet niemals blind dessen gespeicherte PID.

### Runliste, Replay und Thread-Kontext

```ts
type RunSummary = {
  runId: string; goal: string; status: string;
  startedAt: string | null; endedAt: string | null; current: boolean;
  summary: string;
  reply: {kind:"answer"|"report"|"summary"; text:string; truncated?:boolean} | null;
};
```

Die Runliste umfasst Archiv plus aktuellen/letzten Hive-Run, älteste zuerst (Sortierung nach `startedAt`, sonst Run-ID), einschließlich der bounded `summary`-Zusammenfassung und `reply` (null für alte Runs). Reply-Text stammt aus state.json oder dem archivierten run_reply-Ereignis und ist auf 4000 Zeichen begrenzt; Kürzung setzt truncated:true. GET /api/runs liefert dieselbe Form auch im Single-Modus (mit Client-Header). `current` bedeutet Übereinstimmung mit der Run-ID in `state.json`, nicht zwingend einen lebenden Prozess. `status` übernimmt `run_finished.status`, ersatzweise den State-Status, sonst `unknown`; nicht mit `ChatSummary.status` verwechseln.

Replay liest ausschließlich `<hive>/runs/<runId>/events.jsonl`, nicht die aktuelle Root-Datei. Es liefert nur vollständige LF-terminierte, als JSON-Objekt lesbare Zeilen; ungültige Zeilen werden übersprungen. Run-ID: `^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$`. Antworten: 400 `Invalid run ID`, 404 `Run archive not found`, 403 `Forbidden archive path` bei Pfadausbruch oder 413 `Archive exceeds 20 MiB`. Replay ist ein JSON-Read, kein SSE-Stream und keine Wiederaufnahme eines alten Runs.

Vor dem nächsten Registry-Run wird das Kontextpaket aus Dateien neu aufgebaut: Projektnotizen, Dreaming-Gedächtnis, andere Chats desselben Projekts sowie verdichtete ältere und detaillierte jüngste Turns dieses Chats. Der Planner (id `michael`) erhält ein nach seinem Modell budgetiertes Paket in geschätzten Tokens, der Developer (id `dwight`) einen separaten modellbezogenen Kurzbrief; die Gates erhalten nichts Neues. Der Server übergibt `<hive>/control/thread-context.json` per `--thread-context`, die direkte Registry-CLI baut dasselbe Paket selbst. v2-Dokumente, Limits, v3-Transport und v1-/v2-Kompatibilität stehen in [Abschnitt 12](#12-context-system-registry-only). Es werden keine alten Pi-Prozesse fortgesetzt und keine vollständigen Transkripte zugesichert.

### Unscoped Aliase und aggregiertes Control

In Registry-Betrieb wählen die unscoped Aliase den zuletzt über einen Run-POST ausgewählten Chat dieses Servers, ersatzweise den Chat mit neuestem `chat.json.updatedAt`; reine UI-Navigation ändert das nicht. Ohne Chat: 404 `No active chat`. Für neue Clients immer Scoped-Routen verwenden. `/api/runs/release` ist der Registry-Alias für Release; `/api/stop` und `/api/runs/stop` sind Registry-Aliase für Stop; im Single-Modus die dokumentierte `/api/runs/stop`-Route verwenden.

`GET /api/control` ist im Registry-Modus **kein einzelner Chat-Snapshot**, sondern:

```ts
{
  v: 1; enabled: true;
  running: number;
  pendingHuman: number;
  chats: ({projectId:string; chatId:string} & (
    ChatControl | {
      v:1; enabled:true; run:null; pendingHuman:null;
      lastExit:ChatControl["lastExit"]; recoveryRequired:boolean;
      orphan:ChatControl["orphan"];
    }
  ))[];
}
```

`chats` enthält nur Chats mit lebendem Run, offener menschlicher Frage oder Recovery-Lease; noch nicht instanziierte Hive-Controller liefern die kompakte Form. `pendingHuman` zählt aktuelle offene Fragen, `running` zählt auch Recovery-Leases. Die Desktop-Tray-Auswertung akzeptiert diesen Zähler sowie das frühere Single-Snapshot-Objekt. Accounts-/Provider-Routen bleiben serverweit, nicht pro Thread.

### Fehler und Kapazität

- **400:** ungültige IDs/Namen/Titel/Typen/Pfade/Runparameter, zusätzliche Verwaltungsfelder oder kein JSON-Objekt.
- **403:** fehlender Client-Header, nichtlokaler Peer/Host, falscher Origin oder Archivpfadausbruch.
- **404:** unbekanntes Projekt (`Project not found`), unbekannter Chat (`Chat not found`), fehlendes Archiv, kein aktiver Alias-Chat oder nicht unterstützte Route/Methode.
- **409:** `single_mode`; bereits laufender Chat, fremde/ungeklärte Hive-Lease, laufende Chats beim Entfernen, defekte Metadaten, doppelter Workspace (`Workspace already registered`), belegter Registry-Lock (`Registry is busy`) oder schließender Server. Die konkrete Fehlermeldung variiert nach Prüfpfad, z. B. `Chat is running or requires recovery` oder `A run is already alive or the server is closing`; es gibt keinen einheitlichen Konflikt-Code.
- **413/415:** Body-/Archivgrenze überschritten bzw. falscher Content-Type.
- **429:** Registry-Runlimit erreicht → exakt `{error:"too_many_runs"}`; davon getrennt Instanz-Chatspool voll → `{error:"Chat queue is full"}`. Es wird kein Run für später eingereiht. Nach Freigabe eines Slots erneut starten.
- **500:** unerwarteter interner Fehler, bereinigt als `Registry operation failed` bzw. `Control operation failed`.

### Registry coordination

CLI and desktop writers share the local OS lock on `<data>/.registry.sqlite` and an exclusive
`.registry-lock` marker for compatibility. The zero-length SQLite gates are permanent. Replacing
one while another process has it open breaks mutual exclusion. Tagged local markers left by a
previous gate holder can be reclaimed even after PID reuse. Foreign markers block acquisition.
On filesystems with hard links the gate writes and flushes its private draft before linking
it to the public marker. A crash before publication can leave an unused temporary file.
A crash between linking and unlinking the draft leaves two names for the same marker.
Recovery checks both names and the local token. Other filesystems keep the exclusive-create
fallback, where a fresh empty registry marker can block retries for 30 seconds.
This protocol assumes local filesystems and cooperating clients.

On contention HTTP handlers wait outside the critical section, for up to five seconds. They retry
acquisition only. They never replay a write callback. Team and task starts validate the current
chat, check capacity, take the Hive lease and save title, engine and any goal claim under the
same registry lock. A caught metadata write failure releases the lease. A crash can still leave
a lease requiring recovery. During an outstanding launch a matching reservation is reported
with `run.starting` and without a PID. It cannot be manually released by this controller.
The CLI and desktop count each occupied Hive once, including task leases. Pipeline takes the
same capacity check under lock for launches and gate decisions. Cancellation stays available.

The project list, aggregate control and ordinary busy queries share work only among requests
waiting for a new scan of the same kind. Long scans yield between chats, archived runs and
journal chunks. A local edit or run transition can restart a partially read listing at most twice.
Views are advisory. Other processes can change files mid-scan. A guarded update probes fresh
status and reserves the app in one synchronous turn. A corrupt Pipeline record marks just
that chat as an error in the sidebar. The affected launch, deletion and update guards still
fail closed. A valid published status takes precedence over leftover launch diagnostics.

The same bounded cache can supply terminal summaries for the early launch check and the sidebar.
Only a complete global listing prunes it. Live rows are read again, and the most recent row is
expanded for the active chat if necessary. After model lookup, admission streams every current
status under the registry lock. It checks the oldest pending run, the current gate and digest
for a decision, or the suspended state for a resume. A mismatch returns HTTP 409 before a
worker can start. Python independently checks the checkpoint and approved content.

### Pipeline sandbox HTTP

`POST /api/projects/:p/chats/:c/pipeline/runs` accepts `sandbox: {mode:"scranton"|"docker"|"host", image?, trustHost?, windowsMode?}`. For a new real run, omitting `sandbox` means `{mode:"scranton", windowsMode:"low"}`. There is no fallback to another mode. Host is not OS isolation and requires `trustHost:true`; only an actual acknowledgement is forwarded as `--trust-host`. Resume and gate decisions keep the existing run's persisted mode and trust. For the bundled demo only, Host needs no acknowledgement and an omitted sandbox selects Scranton if a fresh Low probe succeeds, otherwise Host.

| HTTP | Sandbox validation |
|---|---|
| 400 | Unknown mode or field, `image` outside Docker, `trustHost` outside Host, invalid `windowsMode` or `windowsMode` outside Scranton, or `setup[i].network:true` in Strict (the error names `setup[i].network`). |
| 409 | Real Host run without `trustHost:true`, or Scranton unavailable after a fresh probe of the requested Windows mode; includes the reason. |
| 503 | Unusable Pipeline engine. |

`GET /api/pipeline` adds `sandbox.native: {platform, available, reason, modes: {low, strict}}`. Each mode reports `{available, reason, backend, checkNetwork, setupNetworkAllowed}`. Native `available` is true if either mode is available. This capability probe is cached for three seconds and independent of Docker. A failed Docker probe must not delay it. Completing a Docker build invalidates cached and in-flight image probes. An outstanding request checks the new result before it can launch work. Run details report the execution policy in `status.sandbox`.

Pipeline native reports `seatbelt` on macOS and `bubblewrap` on Linux. Both use `checkNetwork:"none"` and allow only explicitly networked setup commands in `low`. The wire name `windowsMode` stays the same on all platforms. On **Windows**, `low` (`low-integrity`, default) restricts writes with Low integrity but leaves ordinary Medium files readable and leaves network open. `strict` (`appcontainer`) reads only what Windows permits AppContainers to read and blocks network for checks and setup. For networked setup with offline checks on Windows, choose Docker explicitly. The native mode does not mount `/workspace/.pipeline`; setup output stays in the workspace. See [PIPELINE.md](PIPELINE.md) for the full routes, run events and [follow-ups](PIPELINE.md#offene-punkte-der-nativen-sandbox).

### Task chats (reserved scope `tasks`)

A task chat belongs to no project. Its chats live in the reserved built-in scope with the fixed id `tasks`: never stored in `projects.json`, never returned among `projects`, never renamed or removed, never matched as the project of a folder. A hand-written `projects.json` entry with id `tasks` is ignored. Registry mode only; Single mode has no task scope. Guide: [Tasks without a project](guide/tasks.md).

Storage: `<data>/projects/tasks/chats/<c>/chat.json` (the normal `Chat` plus `engine:"task"`), the hive at `.../<c>/hive/` and the private working folder `.../<c>/work/`, created empty with the chat. It is inside the data directory and therefore never a valid project workspace. Removing a task chat deletes `chat.json` and `work/`; the hive is kept as for every chat.

| Route | JSON request | Success |
|---|---|---|
| `POST /api/projects/tasks/chats` | `{title?:string, engine?:"task"}` | `201 {chat:Chat & {engine:"task"}}`; any other `engine` 400 |
| `POST /api/projects/tasks/chats/rename` | `{id, title}` | `200 {chat}` |
| `POST /api/projects/tasks/chats/remove` | `{id}` | `200 {ok:true, cleanupWarning?:string}`. 409 while running |
| `POST /api/projects/tasks/chats/:c/runs` | `{request:string, sandbox?, trustedHost?, permissions?, models?:{pam:{provider,model,thinking?}}, approvals?, sandboxImage?, sandboxNetwork?}` | `202 {ok:true,pid:number}` |
| `POST /api/projects/:p/chats` with `engine:"task"` | | 400 `The task engine is only for task chats` |

All scoped reads and actions (`events`, `live`, `state`, `control`, `runs`, `runs/:runId/events|diff|thoughts`, `runs/:runId/agents/:instanceId/stream`, `approvals`, `chat`, `hitl`, `stop`, `release`, `context`, `context/reset|restore`) work with `P = /api/projects/tasks/chats/:c` unchanged. `restore-points` returns `{points:[]}` and `undo` answers 404 `No restore point available`: a task run keeps no restore point.

A task run starts `scranton agent pam` with `--conversation` in the chat's private folder: one Assistant (id `pam`), no planning or milestones, the chat's earlier turns as context, its final report published as `run_reply {from:"pam",kind:"report"}` and the run finished with summary `Task finished [TASK_COMPLETE]` (or `[BLOCKED]`, or `without a status keyword`). Run-body fields other than the ones listed above (`demo`, `noPlan`, `lead`, `conversation`, `workflow`, `maxParallel`, `maxCycles`, `maxStalledCycles`, `milestoneTokenBudget`, `workspace`) answer 400 `Task chats do not take <fields>; allowed: ...`; a `models` key other than `pam` answers 400. The sandbox is the configured default (normally `scranton`); host execution needs `sandbox:"host"` with `trustedHost:true` exactly as for `/api/runs`, else 400 `Host execution requires trustedHost:true`. Access rules do not change: credential-category paths (including everything under `~/.config`) and the home folder ask a human in every mode.

`GET /api/projects` adds, in Registry mode, `tasks: {id:"tasks", chats: ChatSummary[]}` next to the unchanged `projects`; a task chat's summary carries `engine:"task"`. Task chats count toward `running`, `maxConcurrentRuns`, `/api/control` (with `projectId:"tasks"`) and `/api/app/busy`. Project-level routes answer the scope with 400 `Task chats belong to no project; this is only available for projects`: `POST /api/projects/rename|remove` with `id:"tasks"`, `/api/projects/tasks/dreaming...`, `/skills...`, `/context` (project document, settings, notes) and `/pipeline/detect`. The chat context document of a task chat has no notes, no other chats, no Dreaming memory and `instructions:null`.

CLI: `scranton task "<instruction>" [--chat ID] [--data DIR] [--model P/M] [--thinking L] [--trusted-host]`, `scranton task --list`; `recover`, `undo`, `approve` and `watch` take a task chat as `--data DIR --chat ID` without `--project`.

### Speicherung und Desktop-Import

`<data>/projects.json` ist `{v:1,projects:Project[]}`; je Thread liegen `chat.json` und standardmäßig `hive/` unter `<data>/projects/<p>/chats/<c>/`. `hiveDir` darf für den internen Legacy-Import extern sein, ist aber kein erlaubtes Chat-POST-Feld. Der Desktop startet `app-server --data <appData> --legacy-workspace <documents>/Scranton/workspace`. Nur wenn `projects.json` fehlt und `<data>/hive` existiert, entsteht Projekt `{id:"scranton",name:"Scranton",workspace,createdAt}` mit Chat `{id:"legacy",projectId:"scranton",title:"Previous runs",hiveDir:<data>/hive,createdAt,updatedAt}`. Der alte Hive wird referenziert, nicht verschoben. Bei leerem Profil beginnt die Registry ohne Projekte.

## 9. Roles, gate workflow and custom prompts

The five role IDs are `michael` (Planner), `dwight` (Developer), `oscar` (Code Reviewer), `hank` (Security Auditor), `angela` (QA Tester); the names are display text only. `POST /api/runs` and scoped follow-up `POST P/runs` accept optional `workflow:{gates:string[][]}`. Each nonempty stage contains only gate roles (`oscar`, `hank`, `angela`), with no duplicate role anywhere; at least one stage is required. Invalid workflows return 400 before spawning. Engine default: `[["angela"]]`. `--gates "oscar+hank,angela"` is supported by run, demo and app-server (as a launch default).

`defaults.workflow` is the effective workflow; defaults.models holds configured role provider/model refs or null. Run model/thinking overrides are validated against the signed-in own catalogue in all Team sandbox modes. Omitted roles retain configured defaults, otherwise use Automatic. No Docker-specific explicit-model rule or ignored overrides.

Global control endpoints (single and registry modes):

| Route | Body | Success |
|---|---|---|
| `GET /api/agents` | none | `200 {roles:Role[],workflow:{default:[["oscar","hank"],["angela"]]}}` |
| `PUT /api/agents/:id/prompt` | `{text:string}` | `200 {ok:true}` |
| `DELETE /api/agents/:id/prompt` | none | `200 {ok:true}` |

Role: `{id,name,title,keywords,tools,gate,prompt:{source,text,editable,builtinText,missingKeywords}}`. Missing expected bracketed keywords are advisory only. PUT requires nonblank text, at most 32768 UTF-8 bytes; writes are atomic. Config-pinned prompts reject PUT/DELETE with 409. DELETE restores built-in fallback. Unknown IDs return 404. Without control these routes are 404; all require the same loopback peer/Host, exact Origin when present and `X-Scranton-Client: 1` checks. PUT additionally requires JSON and the existing body bound (oversize 413).

Resolution: explicit agents.<id>.skill, saved prompt under <promptsDir>/<id>.md, then built-in/starter prompt. Single mode uses <hive>/prompts, Registry uses <data>/prompts. Each run snapshots resolved text once; each invocation receives it as host-side workflow input. No Pi CLI flag or Docker prompt mount. Events expose source and SHA-256 only.

## 10. Custom agents and persistent agent settings

Available in both single and registry mode, globally rather than per chat. Every agent route requires enabled control, loopback peer/local Host, `X-Scranton-Client: 1` and the exact server Origin when supplied. POST/PATCH/PUT require JSON object bodies <=262144 bytes before parsing. Wrong methods or disabled control return 404. Error bodies remain `{error:string}`.

| Route | Body | Success |
|---|---|---|
| `GET /api/agents` | none | `200 {roles:Role[],workflow:{default:[["oscar","hank"],["angela"]]},warnings:string[]}` |
| `POST /api/agents` | `{id,name,title,instruction,passKeyword?,failKeyword?,tools?,model?,thinking?}` | `201 {ok:true,agent:Role}` |
| `PATCH /api/agents/:id` | mutable fields from creation except id | `200 {ok:true,agent:Role}` |
| `DELETE /api/agents/:id` | none | `200 {ok:true}` |
| `PUT /api/agents/:id/prompt` | `{text:string}` <=32768 UTF-8 bytes, trimmed nonempty | `200 {ok:true}` |
| `DELETE /api/agents/:id/prompt` | none | `200 {ok:true}` |

Role shape: `{id,name,title,kind,builtin,gate,keywords,passKeyword?,failKeyword?,tools,instruction,defaultInstruction?,model:{value:{provider,model}|null,source,pinned},thinking:{value:string|null,source,pinned},prompt:{source,text,editable,builtinText,missingKeywords}}`. Catalog order is the five built-ins then custom agents in creation order. Sources for model/thinking are `env|config|settings|none`; env/config pins independently prevent editing that field. Config skill pins prevent prompt writes. Prompt source remains `config|custom|builtin`.

Custom IDs match `^[a-z][a-z0-9]{1,19}$`; reserved built-ins, routing names and Windows device names are refused before path construction. Name <=40, title <=60, instruction 1..1000 characters; control characters stripped. Pass/fail keywords match `^[A-Z][A-Z0-9_]{2,39}$`, are distinct and cannot collide with BLOCKED, built-ins or any registered role; defaults `<ID>_PASSED` and `<ID>_FAILED`. Tools are a nonempty subset of read, grep, find, ls, bash (Windows powershell fallback); write/edit are forbidden. At most 12 custom gates. The Planner and the Developer accept only model/thinking patches; built-in gates additionally accept instruction (`null` restores default). Custom instructions cannot be reset to null. Built-ins cannot be deleted.

Invalid fields return 400, unknown IDs 404, duplicate IDs/capacity/pinned fields 409. Definitions and model/thinking settings are atomically stored in `<settingsDir>/agents.json` (`{v:1,agents:{[id]:entry}}`), where settingsDir is dataDir in registry mode, otherwise hiveDir. Every load revalidates: invalid hand-edited entries are skipped, reported in warnings and doctor, and cannot execute. Creating a custom agent writes NO prompt file: the current definition deterministically generates a starter (`prompt.source:"builtin"`, editable, builtinText = starter). Prompt deletion restores that starter; definition deletion also removes its saved prompt. Active runs retain snapshots.

`GET /api/control` defaults include agents in catalogue order, thinkingLevels and models for all registered IDs. Effective model precedence in every Team mode: per-run models > environment > config > agents.json > Automatic. Registered custom gate IDs are accepted in workflow/model overrides; metadata/definition/prompt snapshots remain run-scoped.

Gate tool configuration is deliberately restricted on every `loadConfig`, including `visualize`: `agents.oscar.tools`, `agents.hank.tools`, `agents.angela.tools` and custom `agents.<id>.tools` must be nonempty read-only allowlists (read, grep, find, ls, bash; Windows powershell fallback). Invalid built-in overrides fail with a ConfigError naming `agents.<id>.tools`; existing write/edit overrides must be removed. Shell access can still modify files and is not an OS security boundary.

All pi.* config, SCRANTON_PI_COMMAND and agents.<id>.extraArgs are rejected with actionable errors. Gate tools are validated at config load; no resource-loading or tool-changing CLI bypass. Scranton ignores Pi extensions and server settings. [Code Mode](guide/code-mode.md) loads personal MCP servers through the CLI or desktop. The dashboard HTTP API cannot register, enable or reconfigure a trusted server. The main desktop window uses the origin-checked `mcp_manage` command with native mutation confirmation. Shell remains writable inside the selected OS executor.

CLI: `scranton agents`, `scranton agent set-model <id> --provider P --model M [--thinking T]`, `scranton agent remove-model <id>`, `scranton run --gates "oscar+seclint,angela"`. Custom gates are used through workflows; standalone custom-agent commands are currently refused. Settings and prompt directories are never mounted into containers; only the resolved invocation prompt crosses that boundary read-only. Subscription minting and API-key handling remain provider-selected as documented in §7.

### Scripted samples in a registered chat

The server assigns a new Team demo its own `projects/<project>/chats/<chat>/demo-<runId>` folder after admission. The control response keeps the project's default workspace. The active run and `run_started.workspace` report the actual destination. Sample files live with chat history. A standalone single-Hive dashboard and the CLI demo still write to their configured workspace. A Pipeline demo uses `pipeline/runs/<runId>/demo-source` and never receives the registered project as its source.

Team run lists and Pipeline run lists can carry `simulated:true`. A Pipeline detail response also marks `status.simulated` for the published sample source. The UI displays demo charts separately and excludes those rows from chat totals. These indicators grant no access. A bound Pipeline input may briefly have a public `running` / `prepare` preview with an empty task before the first status. The supervisor checks ownership and recovers interrupted starts before using the preview. If it cannot establish ownership and there is no saved status, inspection returns 503.

## 11. Team conversation mode

Both `POST /api/runs` and scoped `POST P/runs` accept optional `conversation:boolean`. Non-booleans return 400 before spawning. Explicit true/false becomes `--conversation`/`--no-conversation`; omission retains CLI/env/config defaults (engine false). The UI sends true for new runs, follow-ups and demos. Control discovery includes the fake `question` scenario; its default request is `How does the Team orchestrator handle a request?`, matching its scripted answer. `defaults.execution.conversation` is omitted unless true. Child agents receive SCRANTON_CONVERSATION=1|0, including Docker/RPC launches. No additional filesystem or dialog API is introduced.

Conversation runs emit agent_message plus exactly one run_reply immediately before run_finished (see EVENTS.md). The latter is persisted in state.reply and exposed without sender in RunSummary.reply. Follow-up planning sees bounded earlier replies as context, not instructions. The report phase is best-effort: stop/failure/timeout never changes a completed milestone outcome or raises a human question. Off-mode events/state/CLI output retain their prior format.


### Lead mode

Both run routes also accept optional `lead:boolean` ([lead mode](guide/team-roles-gates.md#lead-mode): the Planner steers the whole run as one session). A non-boolean returns 400 `Invalid lead` before spawning. Explicit true/false becomes `--lead`/`--no-lead`; omission keeps the CLI/env/config default (engine false). `noPlan:true` together with an effective lead (`lead:true`, or an omitted `lead` while the configured default is on) returns 400 `Lead mode needs the Planner: lead cannot be combined with noPlan` before spawning; `lead:false, noPlan:true` is accepted. Demo runs accept the field. `defaults.execution.lead` is omitted from control discovery unless true. The run form's **Orchestrator leads the run** checkbox (Advanced) sends `lead:true` only when ticked and clears **Skip planning**; follow-ups carry it like `noPlan`. Events are described in [EVENTS.md](EVENTS.md#lead-mode-additive-v1).

## Live activity (additive)

- `GET /api/live` und `GET /api/projects/:p/chats/:c/live` liefern 200 mit dem Liveobjekt aus
  [EVENTS.md](EVENTS.md#live-activity-and-usage-additive-v1), `Cache-Control: no-store`.
  Ohne Datei/passenden aktiven Run: `{v:1,runId:null,updatedAt:null,instances:{}}`.
- Die Zugriffsschutzregeln sind identisch zur benachbarten State-Route: Registry-Aliase und Scoped-GETs
  verlangen Loopback, lokalen Host, `X-Scranton-Client: 1` und gegebenenfalls exakten Origin.
  Der unscoped Single-Read behält wie `/api/state` seine bisherigen Leseregeln.
- `RunSummary` ergänzt `usage:{tokens,cost}|null`; aus archiviertem `state.usage`, bei alten States
  aus der Summe der Agententotals. Kein Reasoning in Archivantworten.

Clients pollen Live nur bei sichtbarer Seite und aktivem Run einmal pro Sekunde, prüfen Run-ID und
aktive Instanz und rendern ausschliesslich als Text. Fehler/404 schalten Live still ab.

## 11. Project dreaming (Registry only)

The project-scoped structural Dreaming routes are `GET /api/projects/:id/dreaming` and POSTs at `/preview`, `/sweep`, `/settings`, `/rollback`. All use the existing scoped loopback/Host/Origin/client-header protections; POSTs require JSON objects <=262144 bytes and reject extra fields. Preview/sweep/rollback accept only `{}`. Settings accepts optional strict booleans `enabled`/`applyPolicy`/`reflectionEnabled`, integer `intervalMinutes` (15–10080), `reflectionModel` (provider/model string or null), integer `reflectionMaxOutputTokens` (256–4096) and integer `reflectionTimeoutSeconds` (10–60). Success is 200 with the version-1 Dreaming payload, not a wrapper; busy/recovery conflicts are 409, Single mode is 409 `single_mode`.

Reflection adds `GET /api/projects/:id/dreaming/proposal` (200 reflection status), `POST /api/projects/:id/dreaming/propose` with `{provider?,model?}` (202 complete Dreaming status after synchronous preflight), `POST /api/projects/:id/dreaming/proposal/apply` and `/proposal/reject` with `{proposalId}` (200 complete status), and `POST /api/projects/:id/dreaming/cancel` with `{}` (200 complete status). The same guards and strict body limits apply. Propose uses the authenticated catalog selection or configured model; 202 confirms acceptance, not successful completion or adoption. Poll status to observe running/ready/failed/cancelled. Pending proposals require explicit ID-specific review; deterministic commands never call a model. Project removal drains local generation and checks for cross-process leases before deleting history.

The complete response includes a 64-digit lowercase hex `revision` and `undo`, either null or the changes that rollback would restore. Optional flags include `staleProposal`, `reflectionFull`, `cancelRequested` and a `cleanupWarning` message for a committed change. Clients should send `If-Match: "dreams-<revision>"` on every POST. Invalid syntax returns 400 and stale state returns 412. The request remains compatible with clients that omit this header. Model requests recheck state after catalogue lookup even without the header. Scheduled jobs never retry identical failed inputs automatically. At most one explicit retry is available within the attempt limit.

Defaults: scheduling off, policy application independently off, interval 360 minutes. Scheduling runs only in the live Registry server, defers project activity/recovery and is stopped on server close. Explicit sweeps require no model. New runs may receive bounded, live-source-revalidated advisory project memory; separately opted-in retry caps cannot exceed current operator ceilings and require an exact current evaluator cohort. No approvals or mandatory checks are inherited or removed. Full payload, provenance/privacy, CLI, replay exclusions and legacy Pipeline coverage: [DREAMING.md](DREAMING.md).

## Project skills (Registry only)

The Pipeline skill library of a project ([SKILLS.md](SKILLS.md)) has three routes with the same protections as the Dreaming routes (loopback peer, local Host, `X-Scranton-Client: 1` also on GET, exact local Origin when supplied; POST bodies are JSON objects of at most 262144 bytes without extra fields). Each engine call is one deterministic `skills` command with a 60 s timeout; no route calls a model.

| Method | Path | Body or query | Result |
|---|---|---|---|
| GET | `/api/projects/:p/skills` | — | `{ library, enabled, recording, learning, lastLearn, status }`; `status` is the engine's `skills status` document, which the engine also produces without `library.json` and without creating anything |
| GET | `/api/projects/:p/skills/journal` | optional `limit` 1–200, default 50 | the engine's journal document |
| POST | `/api/projects/:p/skills` | `{ action, id?, mode?, to? }`, `action` one of `on`, `off`, `learn`, `rollback`, `approve`, `reject`, `disable`, `lock`, `unlock` | the engine result plus `{ library, enabled, recording }` |

Arguments follow `scranton skills`: `mode` (`auto`, `propose`, `observe`) only with `on`, `id` only and required with `approve`/`reject`/`disable`/`lock`/`unlock`, `to` (integer ≥ 0) only with `rollback`. `learn` is the deterministic cycle (ingest, decisions, gaps) without a learner model; it also works while recording and does not create `library.json`. `enabled` means `library.json` exists and `recording` that it does not: every real run records its outcome by default, and only `on` or `off` create `library.json` (`off` with mode `off`, which stops the recording). The mode itself is in `status`. `learning`/`lastLearn` describe the background learner cycle the server starts after a real run (see [SKILLS.md](SKILLS.md#scranton-integration)).

For a conditional decision, send `If-Match: "skills-N"` on POST, replacing N with the
nonnegative `status.revision` returned by GET. Use zero for a fresh recording project.
This is the decision revision, independent of evidence, cycle status or journal-only updates.
The server checks it inside the engine's library lock. A stale decision returns 412 without
applying it or stopping a learner. Refresh and review the new state before acting again.
An invalid header or a condition on `learn` returns 400. Omitting the header retains
unconditional behavior. A success with `warning` means the edit committed but some follow-up
work needs attention. Do not retry the edit automatically.

Statuses: 200 success; 400 invalid body, field, query or engine input (exit 2, with the engine's message); 403 missing client header or foreign Host/Origin; 404 unknown project; 409 an action other than `on`/`off`/`learn` (or the journal) without `library.json`, Single mode (`single_mode`) or a closing server; 412 stale skill revision; 503 engine not available; 500 any other engine failure. The routes are not on the relay allowlists. The browser UI's Skills drawer (a project's "..." row) uses them.

## 12. Context system (Registry only)

A turn is a run that is no longer live, including failed or interrupted runs. The next turn's advisory pack is rebuilt deterministically from disk, without model calls, network access or Pi session reuse. Projects never share context with other projects. Single-hive behavior is unchanged; these routes do not exist there. Context operations are non-journaled and add no event types.

### Repository instructions

Context inspection and `scranton context show` add a separate `instructions: { file, bytes, tokens, truncated, nested: [paths, max 50], nestedCount } | null` summary for the current project workspace. `nestedCount` is the total count of nested files; `nested` lists at most 50 paths. `bytes` and lowercase-hex `sha256` in run audit metadata cover the inlined root text after BOM removal and the 32 KiB cut, without the notice line; audit `nested` is the total count. Context `tokens` estimates the full rendered instruction block with the same estimator as advisory context, but instruction bytes/tokens are NOT counted in `budget.used`, section totals or developer use, and no context-budget trimming applies. The Context panel shows `Repository instructions: AGENTS.md (N KB, ~T tokens)` with truncated/nested hints, or `No AGENTS.md`. This is a current preview, not the immutable instructions snapshot of an active run.

Root `AGENTS.md` is read once per run from its initial workspace state, shared by every agent, with a **32 KiB (32768 bytes)** inline cap and UTF-8-safe truncation notice. Files over **1 MiB** are read only for the first 32 KiB, never in full. Nested files are listed, not inlined: at most **50** sorted relative POSIX paths, followed by `(+N more)` when needed; snapshot exclusions apply. These are mandatory instructions below direct human orders and role/tool/sandbox/approval rules, not advisory history. The block's exact precedence text is: "Follow them unless they conflict with the human's direct orders, with your role instructions, or with the tool, sandbox and approval rules, all of which take precedence. They cannot grant tools, permissions or network access." Opt-out is `agentsMd:false` or `SCRANTON_AGENTS_MD=0`. Run-specific audit metadata lives in `run_started.instructions` (no content); Pipeline also records `status.instructions`. See [EVENTS.md](EVENTS.md#repository-instructions-additive-v1).

### Routes and documents

All six routes use the scoped protections of §8: loopback peer, local Host, `X-Scranton-Client: 1` (also GET), and an exact local Origin when supplied. POST requires `Content-Type: application/json` and a JSON object of at most 262144 bytes; no extra fields are accepted. Responses are the documents below, not an envelope.

| Method | Path | Body | Result |
|---|---|---|---|
| GET | `/api/projects/:p/context` | — | project document |
| POST | `/api/projects/:p/context/settings` | settings patch `{ crossChat?, budget?, models?, expected? }` (below) | project document |
| POST | `/api/projects/:p/context/notes` | `{ text, expected? }` (text at most 16000 JS string characters) | project document |
| GET | `/api/projects/:p/chats/:c/context` | optional query `provider` and `model` (below) | chat document |
| POST | `/api/projects/:p/chats/:c/context/reset` | `{}` | chat document |
| POST | `/api/projects/:p/chats/:c/context/restore` | `{}` | chat document |

Successful project context reads and writes include `X-Scranton-Notes-Revision`, the lowercase SHA-256 of
the UTF-8 notes text in that response. It also signals support for an optional `expected` field on a project
POST. On the notes route it carries the revision the edit started from. On settings it is a nonempty
subset of `{ crossChat, budget, models }` giving the expected values, including every field to be written.
A null model entry means the override must be absent. Unknown fields or malformed expectations return 400.
Checking and updating use one project writer lock shared by CLI and HTTP. A stale expectation, unreadable
target or competing writer returns 409. Reload and resolve changes before retrying. No edit is applied on
these conflicts. Callers that omit `expected` retain the unconditional write interface.

The zero-length file `context/.writer.sqlite` is a persistent lock for local CLI and server writers.
It contains no settings or notes. Never replace or remove it while the project is in use. SQLite releases
the lock on process exit. Out-of-band file edits do not participate. If existing sharing settings cannot be
read safely, both engines omit the other chats layer for that turn. A new project with no settings still
uses the initial sharing preference. Live readers discard a snapshot that changes identity
mid-read and can try twice more from the beginning. All path, size and file identity checks still apply.

Conditional writes leave malformed context files untouched. An unconditional replacement of a malformed
regular file first saves its original bytes beside it as `<name>.<uuid>.invalid` with private file permissions.
Unsafe or oversized files cannot be backed up this way and are refused.

The drawer keeps drafts in memory for the project until an explicit save or discard, including while
switching chats. A budget draft stays tied to the model that was on screen when edited. A changed
recipient requires a new decision. Closing the page ends the draft session.

Errors: 404 for an unknown project/chat or absent Single-mode route; 400 for invalid/extra body fields or oversized notes; existing guard errors are 403 (authorization/origin), 415 (content type), 413 (body size). Notes also have a 65536-byte UTF-8 storage cap.

A settings patch has only `crossChat` (boolean), `budget` (rule or `null` to restore the default) and `models` (an object mapping recipient IDs to rules or `null` to delete an override), with at least one key. A rule is exactly `{ "mode": "percent", "value": N }` with integer N in 1..50, or `{ "mode": "tokens", "value": N }` with integer N in 1000..200000. Patches merge into stored settings; at most 32 overrides may remain. Recipient IDs are `provider/model`, or `model` without a provider, 1..513 characters without whitespace/control characters; `__proto__`, `constructor` and `prototype` are refused. Default: 10 percent, no overrides.

For Pipeline chat reads, query `?provider=<id>&model=<id>` supplies the browser's current planner pick: both or neither, each 1..256 characters without whitespace/control characters, otherwise 400. Without a pick the recipient is unknown. For a Pipeline chat, the reset and restore responses ignore the `provider` / `model` query and always describe the unknown recipient (`known:false`, an assumed 128000-token window); a client that sent a planner pick reads the chat document again with `provider` / `model`. Team reads ignore these queries and use Agents defaults for the Planner and the Developer. At Team run start the effective models include per-run picks on the trusted host; Docker ignores them and uses Agents defaults. Pipeline starts use `models.planner`. Windows are resolved from custom provider declarations, then Pi's local registry, without network access; an unknown window is 128000 tokens (`known:false`).

Project document (example):

```json
{ "v": 2,
  "settings": { "crossChat": true, "budget": { "mode": "percent", "value": 10 }, "models": {} },
  "defaults": { "budget": { "mode": "percent", "value": 10 }, "window": 128000, "percent": [1, 50], "tokens": [1000, 200000], "models": 32, "pipeline": [4000, 18750],
    "pipelineBytes": { "history": [12000, 50000], "context": [4000, 25000] } },
  "notes": { "text": "", "chars": 0, "tokens": 0, "limit": 16000, "updatedAt": null },
  "chats": [{ "id": "", "title": "", "engine": "team", "turns": 0, "lastActiveAt": null, "reset": false }] }
```

Chat document (example; what the next turn would receive now, excluding the live run):

```json
{ "v": 2, "engine": "team",
  "settings": { "crossChat": true, "budget": { "mode": "percent", "value": 10 }, "models": {} },
  "reset": null,
  "model": { "id": "anthropic/claude-sonnet-4-5", "window": 200000, "known": true },
  "budget": { "tokens": 20000, "used": 1053, "mode": "percent", "value": 10, "source": "project", "capped": null },
  "turns": { "total": 7, "visible": 5, "detailed": 4, "condensed": 1, "omitted": 0 },
  "otherChats": { "chats": 2, "turns": 5 },
  "notes": { "chars": 120, "tokens": 30, "limit": 16000, "cut": false },
  "memory": { "chars": 0, "tokens": 0 }, "truncated": false, "degraded": false,
  "sections": [{ "id": "recent", "title": "This chat - recent turns", "chars": 4210, "tokens": 1053, "text": "...", "exact": true }],
  "developer": { "model": { "id": null, "window": 128000, "known": false },
    "budget": { "tokens": 1280, "used": 450 }, "chars": 1800, "tokens": 450, "text": "..." } }
```

`engine` is `team` or `pipeline`; `reset` is null without a marker. Non-empty `sections` follow the order `notes`, `memory`, `other-chats`, `earlier`, `recent`. Team sections are exact injected text (`exact:true`, apart from the orchestrator's wrapper); `budget.used` and section `tokens` are estimates from weighted Unicode units, not a tokenizer. ASCII and U+2026 count as 1 unit, other code points through U+2E7F as 2, all others as 4; tokens are `ceil(units / 4)`. Both documents are v2; the old char/byte `budget.limit` is gone. `budget.source` is `model` when an override applies, otherwise `project`; `capped` is null, `min`, `window`, `max` or `engine`. Team budgets are `max(256, min(raw, 200000, floor(window / 2)))`, with `raw = floor(window * percent / 100)` or the fixed token value. The developer's independent model budget B gives a brief of `min(B, max(250, min(2000, floor(B / 10))))` tokens. Pipeline sections are readable wire projections (`exact:false`), `budget` includes `historyBytes` and `contextBytes`, and `developer` is null; `recent` projects the existing history `runs`, the other conversation layers project `context`. `truncated` signals bounded reading/rendering; `degraded` signals fallback to legacy context after an internal error or at least one unreadable run or artifact.

Pipeline's engine prompt budget (default `max_prompt_bytes = 200000`) bounds the allowances for the planner's effective B tokens: `H = max(12000, min(3 * B, floor(200000 / 4)))`, `C = max(4000, min(B, floor(200000 / 8)))`. The shown budget is `floor((H + C) / 4)` tokens (4000..18750); `capped:"engine"` applies when `H + C != 4 * B`. Used tokens are `ceil((min(wireBytes - contextBytes, H) + min(contextBytes, C)) / 4)`, not the literal rendered prompt's tokenizer count. Degraded fallback still reports the computed budget and the legacy context's use.

### Storage and controls

| File | Content |
|---|---|
| `<data>/projects/<p>/context/settings.json` | `{ "v": 2, "crossChat": true, "budget": { "mode": "percent", "value": 10 }, "models": {} }`, at most 65536 bytes; budget/models optional; v1 `{v:1,crossChat:boolean}` remains accepted |
| `<data>/projects/<p>/context/notes.md` | UTF-8 text, at most 16000 JS string characters and 65536 bytes |
| `<data>/projects/<p>/chats/<c>/context/state.json` | `{ "v": 1, "resetAt": null }` or an ISO string for `resetAt` |

Missing/corrupt files read as sharing on, default 10-percent budget, no overrides, empty notes and no reset. Context storage and the Pipeline history reader canonicalise the data-directory root once, accepting links at or above it, then reject every linked component below it; the Team context reader canonicalises ancestors above the hive but rejects a linked hive root and every linked component below it. All three readers reject files with multiple hard links; storage writes use a same-directory temporary file, fsync and atomic rename (mode `0o600`). Notes normalize CRLF to LF and remove controls except newline/tab; empty text clears them. Turns and packs are derived, not separately stored.

With `crossChat:false`, no chat of this project receives or provides the other-chats layer. Reset hides turns of this chat that started at or before the marker from all packs, including sibling digests, without deleting history or renumbering turns. Restore sets `resetAt:null`. Project notes and Dreaming memory are unaffected. Changes affect subsequent packs, not already running prompts. The Context indicator shows `≈` tokens and percent of the recipient's window when used. The drawer shows budget/use, percentages of budget and window, a monochrome meter, model/window, assumed-window and cap hints, and token estimates for sections and the developer brief. Its budget control selects percent or fixed tokens, optionally `Only for <model id>`, with Save and Reset to default (removes the applying override, otherwise the project rule). Before closing, the drawer asks for confirmation to discard unsaved notes or budget edits. In a Pipeline chat, the rule preview is kept within `defaults.pipeline` (4000..18750 tokens); changing the planner pick reloads the chat document. Percentages show `0` for no use, `<0.1` below 0.1 percent, otherwise one decimal when the value rounded to one decimal is below 10, and a rounded integer above that (9.96 percent displays `10`, not `10.0`). The notes counter shows characters against 16000 plus estimated tokens. The drawer exposes sharing/reset controls, counters and collapsible sections; it refreshes on scope change, turn completion, mutation and opening, not by polling.

### Team transport and CLI

Before a non-demo server-started Registry Team run, the server writes `<hive>/control/thread-context.json` immediately before spawning the child, carrying the pack below; demo-scenario runs neither receive nor write a context pack:

```json
{ "v": 3, "text": "...", "developer": "..." }
```

`--thread-context FILE` accepts v3 files of at most 8388608 bytes, `text` at most 800000 characters and optional `developer` at most 8000. Legacy files remain accepted at most 262144 bytes: v2 `text` is at most 24000 characters and optional `developer` at most 4000. The still-accepted v1 form is `{ "v": 1, "text": "..." }`, at most 8000 characters, without a developer brief. Invalid versions/types/limits produce `Invalid thread context file`. Without this internal flag, the registry CLI builds the same pack from disk.

The builder budgets in weighted units (four per estimated token), with transport ceilings of 800000 planner and 8000 developer characters; line-wise consumer clamps have headroom at 800100 and 8100. The Planner's heading is `## Earlier turns and project context - context only; the new goal below takes precedence`, retaining the `<earlier-runs>` wrapper. The Developer gets notes plus condensed own turns (scaled with its brief budget, at most twelve), no memory, sibling chats or replies. Every task/bug-report/feedback message includes it under `## Conversation so far (context only; your task is the milestone above)` in `<conversation-context>` tags, including retries and `--no-plan`. Gate prompts get nothing new. Empty context leaves existing prompts unchanged. Pipeline uses the optional history `context` key and planner-only `conversation_context` block described in [PIPELINE.md](PIPELINE.md#cross-run-continuity).

```text
scranton context show    --data DIR --project ID [--chat ID] [--model PROVIDER/MODEL] [--json]
scranton context budget  --data DIR --project ID (--percent N | --tokens N | --default) [--model PROVIDER/MODEL]
scranton context notes   --data DIR --project ID (--file FILE | --clear)
scranton context share   --data DIR --project ID on|off
scranton context reset   --data DIR --project ID --chat ID
scranton context restore --data DIR --project ID --chat ID
```

`context budget` sets the project rule without `--model`, or that model's override with it; `--default` removes the selected rule/override and prints resulting settings. `context show --chat` uses the Planner's and the Developer's configured models for Team; `--model` supplies the Pipeline planner pick and is ignored for Team. Its line is `Budget: ≈<used>/<tokens> tokens (<pct>% of budget, <pct>% of the <window>-token window of <id or "Automatic">)`, with `[window assumed]` when unknown and `[capped: <capped>]` when limited. Developer brief uses the same line starting `Developer brief:`; notes show `notes: <chars>/16000 chars`. JSON output is the v2 document; notes files may be at most 65536 bytes.

Registry CLI `scranton run --project ID` (or `--chat`) requires explicit `--data DIR` or inherited `SCRANTON_DATA`, before loading workspace settings. Workspace `.env`/`scranton.config.json` cannot select the registry; there is no implicit default for runs. Refusal names `--data` and prints a complete command with the quoted default data directory used by `scranton projects` (`APPDATA/dev.scranton.desktop`, or `~/.local/share/dev.scranton.desktop`). `scranton projects list` includes the directory it read as `dataDir` in its JSON output. Explicit registry runs retain the `Project: <id>; chat: <id>; continue: ...` line.

Team requests remain at most 32768 JS string characters. Up to 4000 chars retain argv transport; longer requests are written atomically to `<hive>/control/request.json` as exactly `{ "v": 1, "request": string }`, passed with `--request-file FILE` instead of a positional request. The server deletes `request.json` when the child exits or fails to spawn, and removes a stale file before a run whose request travels in argv. Both control files are read by the CLI as bounded regular files after canonicalising the file's directory (`thread.js` for context; the identity-checked BOM-aware request reader in `cli.js` for request files): a data path through a junction or symlinked directory is allowed, but each file itself must be regular and nonlinked. The CLI also accepts literal text with `--request-file FILE`: UTF-8 with an optional BOM (dropped), or UTF-16 LE/BE detected by its BOM; invalid text in that encoding is rejected. If the first non-whitespace character is `{`, the content must be exactly the strict v1 envelope (no extra keys); malformed JSON is rejected, not treated as text. Otherwise arrays/scalars and other content remain literal text, minus exactly one final LF/CRLF/CR. The CLI never deletes the file. All request files must be regular, neither symlinks nor hardlinks, and at most 262144 bytes; requests must be non-blank and at most 32768 JS string characters, just like positional input. Every file rejection exits 2 with `Invalid request file` plus a short reason (`not found`, `not a regular file`, `a link`, `too large`, `not valid text`, `starts with { but is not a request envelope`, `empty`, `longer than 32768 characters`; unsafe/changed reads also fail closed). Positional-plus-file input is a usage error. Messages to running agents and HITL feedback are at most 16000 characters each. Pipeline tasks remain 32768 UTF-8 bytes and gate comments remain 4000 characters (argv transport).

### Restore points and undo (Registry only)

These routes have the same loopback/Host/Origin/client-header protections and JSON object/body limits as the context routes above. `P = /api/projects/:p/chats/:c`. They do not exist in Single mode and have no unscoped aliases.

| Method | Path | Body | Result |
|---|---|---|---|
| GET | `P/restore-points` | — | `200 { "points": [{ "runId":string, "createdAt":string, "files":number, "undoneAt":string|null, "remaining":number, "undone":number, "unrestorable":number, "sample"?:true }] }`, newest first |
| POST | `P/undo` | `{ "runId"?:string, "force"?:boolean }`, no other fields | `200 { "runId":string, "restored":string[], "removed":string[], "conflicts":[{ "path":string, "reason":string, "code":"changed"|"unrestorable"|"blocked" }], "warnings":string[] }` |

Omitted runId selects the newest open point, or, if none is open, the newest point not yet timestamped as settled (reporting its unrestorable conflicts and settling it); an explicitly selected settled point still reports its unrestorable files (restored/removed stay empty). IDs match `[A-Za-z0-9_-]{1,128}`. Chats with no Team restore points return `{points:[]}`; undo without a point returns exactly `404 {"error":"No restore point available"}`. Undo holds this hive's run lease (mode `undo`, with heartbeat) throughout selection, workspace locking and writes, releasing it on every outcome. A competing run receives `An undo is running in this chat; wait for it to finish or recover it before starting a run.` Interrupted undo recovery releases only lease/heartbeat (§6), preserving per-file bookkeeping and the real last run. It checks caller-supplied sibling hives before and after taking the workspace lock, but does not lease siblings: a sibling run can start during undo. Registry callers supply all other chats' hives of the project; direct `--hive` has no sibling discovery. The following 409 `{error}` sentences distinguish refusals, even with force: `A run is active in this chat; stop it before undo.`, `A run is active in another chat of this project; stop or recover it before undo.`, `This chat needs recovery before undo.`, `An undo is already running in this chat.`, `Cannot force undo while newer restore point <id> is unreadable.`, and `Newer runs must be undone first: <run ids>. A run stays open while files changed after it are kept; force its undo or leave both.` The last rule applies within one hive, with or without explicit runId. Invalid/extra fields or malformed JSON return 400; authorization/content-type/size failures retain 403/415/413. Unknown scopes/methods are 404. Other internal errors retain sanitized 500 responses. Conflicts are a successful HTTP operation (200), not a 409: `changed` means the file no longer matches what the run wrote (no attribution to a user or another chat); force can overwrite it. `unrestorable` means a missing or unusable pre-image (not an independent regular file, size limit, or size/SHA-256 mismatch); force cannot help. Transient backup read failures (including EBUSY/EACCES or a changed artifact identity) are `blocked`, not persisted as unrestorable, and retried by the next undo. `blocked` means a retryable access/write failure or unsafe path state; the reason includes the error code when present, otherwise a safe guard cause (hardlink, non-regular file, link, unsafe parent or manifest limit), without file contents or absolute paths outside the workspace. Repair the path/access or close programs using the file and undo again; force does not bypass it. Kept `changed` and `blocked` files keep a partial point open (`undoneAt:null`, counted in `remaining`) as the default to continue. An open file is restorable, not undone and not marked `undoUnrestorable`; `remaining` counts exactly these files. A point is settled when `undoneAt` is set OR no file is open, even if the final timestamp save was interrupted; explicit undo writes the missing timestamp. Listing, default selection and reverse-order checks use this definition; unrestorable files remain in conflicts on explicit retries. A created directory that cannot be removed adds a warning such as `Cannot safely remove directory: nested (EBUSY).`, never keeps the point open, and is not a file conflict. Only actually changed paths are reported in restored/removed. A rolled-back first integration removes its empty point.

Team worktree integration retains pre-run bytes of integrated paths in `<hive>/restore-points/<runId>/manifest.json` and `preimages/<sha256>`. It retains the newest ten project points and up to ten additional private demo points. The registry marks a point `sample:true` only if its recorded location matches the chat's validated per-run demo directory. A disjoint, verified sample cannot block project undo, goal preview or undo of a different sample. This exception is unavailable with a bare Hive, a shared workspace or a redirected directory. Force still refuses a newer unreadable restore point. Original files over 16 MiB are not backed up and produce non-restorable conflicts. Shared/direct workspace execution, standalone agents and Pipeline runs do not create restore points. Mixed chats retain points from their Team runs. Undo is per-path, retryable after a partial conflict, and does not reset the Git index/history or unrelated files. These artifacts may contain sensitive original file content.

CLI: `scranton undo [--hive DIR | --data DIR --project ID --chat ID] [--run ID] [--force] [--list]` uses the same Hive resolution as recover. Without `--run`, undo selects the newest run that still has files to undo. List prints run ID, time, total file count and remaining count, distinguishing files still to undo, partly undone (x of y), undone, and nothing can be undone (no backup for n files); missing backups are mentioned in every applicable state. GET also supplies `undone` (files already put back or removed by undo) and `unrestorable` (files not restorable or marked `undoUnrestorable`); `files` remains the total and `remaining` counts only open files. Unreadable entries have `{runId,unreadable:true,createdAt:null,files:null,undoneAt:null,remaining:null}` in the GET result; core also retains `workspace` (null for unreadable entries). They are listed as unreadable, never selected for undo, and left alone by pruning; normal undo of readable points remains usable. Force is refused if an unreadable entry's directory mtime is newer than the selected point's createdAt; the refusal names the entry. Undo prints restored/removed paths, warnings and each conflict reason; changed-after-run conflicts name the exact `--force` retry, while `blocked` files print as `Blocked: <path>: <reason>.` without suggesting force. Exit 0 for success/list, 1 for conflicts or operational errors (including no point/busy/recovery), 2 for invalid arguments. If no file could be undone and all conflicts are unrestorable, CLI prints `Nothing could be undone: no backup for n files.` plus each reason. The run summary names `scranton undo --data <absolute-data> --project <projectId> --chat <chatId> --run <runId>` for Registry runs (retaining sibling-chat checks), or `scranton undo --hive <absolute-hive> --run <runId>` for standalone runs, with quoted directory paths, only for changed files with a point whose `remaining > 0`, and adds `Not restorable: n files have no backup.` when applicable (singular for one file). Every unguarded Team worktree run prints one preflight line without executing Git or reading workspace Git configuration: `Starting from the current files (Git repository; Git is not touched); scranton undo restores pre-run files (limits apply).` The parenthesis is omitted when no repository is detected. Detection only looks for a `.git` file/directory in the folder or its ancestors; core returns `dirty:null,untracked:null`. Direct modes warn that no restore point is kept; private standalone output remains private.

### Authority and limits

The current request wins; notes are subordinate standing preferences, this chat outranks siblings and newer turns outrank older ones. Rendering order is not budget priority: reserve the latest detailed turn, then notes within half the pack's unit budget (with a cut marker when needed), other recent own turns, condensed earlier own turns, sibling digests and finally memory. Other chats use left-over budget only. See [Context budgets and limits](guide/projects-chats-context.md#context-budgets-and-limits) for layer and read limits.

No approvals, completed steps/gates, check success, evidence IDs, checkpoints, sessions or execution state carry over. Fresh workspace/reads/checks/approvals remain required. Redaction is best effort; private absolute paths and proof-like references are masked or dropped and context delimiters are neutralized. Team “Files touched” comes from the Developer's journaled write/edit tool events, not a delivery proof. Corrupt, oversized or linked artifacts degrade individually; unexpected pack errors fall back to the legacy result rather than prevent a run start. Condensation is deterministic, not a model-written summary; token estimates do not establish real-model quality.

## Durable agent streams and tool approvals

These are separate from the Contract-v1 `/events` journal and from HITL plan/circuit-breaker decisions. Authoritative wire details: [AGENT-ROUTES.md](../src/server/AGENT-ROUTES.md), [run options](../.enma/run-options-contract.md), [workflow stream](../.enma/agent-stream-contract.md).

- `GET /api/runs/:runId/agents/:instanceId/stream`; Registry: `GET /api/projects/:p/chats/:c/runs/:runId/agents/:instanceId/stream`. Same loopback/Host/client-header/Origin guards apply, including single mode. SSE `id:N`, `event:chunk`, `data:<stream JSON>`; `event:end` contains terminal status. Ping every 15 s. Query `fromOffset=N` is inclusive; `Last-Event-ID:N` resumes after N and wins over query. Numeric cursors span instance invocations in creation order. Readers must discard earlier chunks for a step on every `attempt_start`, including same-number recovery attempts. Backpressure/disconnect closes the read-only durable client. Lost run owner can end with interrupted without modifying the workflow.
- `GET|POST /api/approvals` and the registry equivalent `/api/projects/:p/chats/:c/approvals`. GET returns the pending, unexpired `waiting_approval` checkpoints as `{approvals:[{workflowId,runId,instanceId,agent,step,callId,tool,args,timeoutSeconds,deadline,repeated?,limitedBy?}]}`. POST `{workflowId,step,callId,approved:boolean,grant?:"read"|"write"}`. Use the step from the displayed card. The server accepts older requests without a step only if that call ID has not previously needed approval in this workflow. A reused ID carries `repeated:true`. A 202 acknowledges submission and the first verdict for that step wins. A superseded step, absent call or foreign workflow returns 404. Expired calls return 409. The usual 400/403/413/415 protections apply. Disabled single-hive control refuses POST.
- Managed waits follow the current worker. A stopped, departed or replaced owner makes the call unavailable. Unreadable ownership returns 503 so the client can retry. A stale heartbeat alone cannot prove death. The dashboard marks a shortened window with `limitedBy:"agent_timeout"`. Reaching the agent limit ends the agent.
- A different decision for the same pending step can return 409 with `{code:"approval_conflict",recorded:"approve"|"deny"|"read"|"write"}`. An identical retry is safe. When the transport accepted the message but Scranton cannot establish which decision won, it returns 202 with `{ok:true,confirmed:false}`. Check the tool result. The desktop preserves these warnings until dismissal or a change of chat.
- For `request_access`, the workflow pauses durably in `waiting_approval` using the same tool-approval machinery. The optional decision `grant` may narrow a requested write to read; `write` is allowed only when write was requested. Without `grant`, approval uses the requested mode. The card shows agent, path, mode and reason as plain text, with write/undo and protected-path warnings. The approval record adds `protected` (`null`, `credentials` or `scranton-state`) and `warning` (string or null). Offer Allow read, Allow write for a write request unless `protected` is `scranton-state`, and Deny. An ordinary denial or an expired approval returns a tool error. The agent can continue within its time budget. Grants apply to all instances of this run from their next tool call; no later run inherits them. These approvals are distinct from breaker HITL and Pipeline gates.
- CLI: `--sandbox scranton|docker|host`, `--sandbox-network allow|none`, `--approve write,edit`, `--approval-timeout 600`; `scranton watch <workflowId>` and `scranton approve <workflowId> <callId> [--step tool:T:I[:mcp:N]] --yes|--no`, with `--hive DIR` or `--data DIR --project ID --chat ID`. Configured tool approvals are opt-in in `ask`; path access follows the policy above, including protected-path clicks in every mode. Timeout/denial becomes a model-visible tool error. Render arguments/text as untrusted text.

SQLite defaults to `<hive>/dbos.sqlite` per chat plus `agent-step-markers`; real DBOS uses only `DBOS_SYSTEM_DATABASE_URL` / `DBOS_DATABASE_URL`, never generic `DATABASE_URL`. Keep database and markers together. Durable reasoning is sensitive and must never enter Contract-v1 events/state. Terminal workflow status is authoritative; agent_state can remain nonterminal after cancellation. Stable invocation keys permit explicit reattachment, not automatic whole-run recovery.


## Project goal

Registry projects with a saved goal include `goalChatId` in `GET /api/projects`. The two local, read-only routes below use the existing loopback, Host, Origin and `X-Scranton-Client: 1` checks. They use the registered project and its latest goal. Neither accepts a workspace or command from the client. The phone relay does not expose them.

- `GET /api/projects/:projectId/goal` returns `{goal}` or `{goal:null}`. It shares the CLI's [goal status](EVENTS.md#goal-mode), including chronological history, budget, last progress, pauses and suggested terminal commands. Milestones expose their ID, title, status and per-role open checks. Final QA includes the verdict, run ID, report prose and checks. Private checkout records and workspace fingerprints stay on the host.
- `GET /api/projects/:projectId/goal/undo-preview` returns `{preview}` with newest-first attempts, per-file actions and totals. No goal returns 404. An active or unresolved run in the project or a change of goal during the comparison returns 409. This is a point-in-time comparison. It does not acquire a workspace lease or perform undo. [Preview semantics](guide/restore-points.md#preview-a-goal)

## Project Git

A controlled Registry server advertises `git: true` in `GET /api/projects`. The project menu uses `POST /api/projects/:projectId/git` with the usual loopback, origin, JSON and client-header checks. The body is `{action, args?: string[]}`. The server resolves the registered workspace. Task chats have no repository.

| Action | Arguments | Result |
| --- | --- | --- |
| `status` | none | `{repository, branch, head, files: [{index, worktree, path, conflicted?, directory?}], conflicts, mergeParents, snapshot}` or `{repository:false}`. `head` is null before the first commit. |
| `init`, `stage`, `unstage` | none, relative paths, or relative paths respectively | `{text}` |
| `commit` | message, optional staged snapshot | `{text}`. A changed snapshot or unresolved conflict returns 409. |
| `diff` | optional `unstaged` (default), `staged` or `untracked`, followed by an optional literal path (required for untracked) | `{text,truncated,snapshot?,conflicts?}` with the full index snapshot for staged changes. While a merge has conflicts, staged previews include a conflict count and omit the snapshot. |
| `log` | optional decimal offset followed by an optional full commit ID | `{commits:[{id,date,author,subject}],next}` where `next` is a numeric offset or null. Use the same ID for successive pages. |
| `show` | optional commit hash or HEAD | `{id,text,truncated}` with commit metadata and a patch excerpt |
| `ask` | commit hash or HEAD, question | `{id,text}` with the resolved hash and model answer |

The desktop passes the staged snapshot from the current status to `commit`. It covers the branch, base commit, pending merge parents and staged paths, modes and object IDs. Working edits and untracked files do not invalidate it. Refresh and review again after a 409. Scranton serializes mutations with its workspace lock. This optimistic check cannot stop another Git client or a hook from changing the index after validation. Calls without a snapshot keep Git’s ordinary commit behavior.

Status and staged metadata have a 16 MiB limit. Scranton rejects incomplete metadata and non-UTF-8 paths to avoid ambiguous file lists. Diffs and commit previews show up to 64 KiB. Untracked previews are restricted to a selected regular file and refuse symlinks, hard links and directories. No tracked diff runs a text conversion or external diff command.

The workspace index and commits belong to the user's repository. Each question sends the selected commit excerpt and question to the Planner’s model with an empty tool list. [Project Git usage](guide/cli-reference.md#project-git)

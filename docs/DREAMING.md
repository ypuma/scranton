# Project dreaming

Dreaming has two separate mechanisms for registered Team and Pipeline projects: local **deterministic structural consolidation** (zero model calls), and optional **model reflection** producing a reviewed proposal. Both are off by default for background work. Ordinary runs and deterministic preview/sweep never initiate reflection. Single-hive/demo mode is not an evidence source.

## Two different source concepts

- [OpenClaw dreaming](https://docs.openclaw.ai/concepts/dreaming) motivates Light/REM/Deep consolidation: deduplicate sourced observations, group recurring structural outcomes, then apply explicit weighted promotion gates.
- [Dream-RSI](https://arxiv.org/html/2609.14858v1) motivates evaluating exploration policies against frozen observed outcomes. Scranton adapts this to bounded retry caps on actual autonomous attempt chains. Dependent milestones are not independent simulated discovery worlds.

These mechanisms complement one another; they are not synonyms or a reproduction of either upstream system. The structural mechanism is not generative. Optional reflection below is separate: neither mechanism is causal repair advice, executable policy evolution, a scientific benchmark or a measured runtime-speedup claim. Python procedural graphs/guidance remain separate and unchanged.

## Evidence and limits

`src/core/dreaming-sources.js` reads only bounded regular, nonlinked files beneath the selected registry project's data directory. External legacy Hive references, malformed/oversized/unterminated journals, ambiguous continuations, truncation and human-intervened chains are excluded or visibly marked unavailable. No fallback follows artifact-controlled paths.

Team uses recorded `cycle_result` chains and, for staged workflows, matching `gate_result` evidence. The evaluation cohort hashes ordered gate stages, audited gate definitions and prompt hashes. Unknown evaluator identity prevents policy replay/adoption. A completed autonomous milestone is required for its descriptive terminal observation.

Pipeline uses upgraded `dream_attempt` events containing `schema:1`, scope, ordinal, result, quality, plan revision and retry ceiling. Scope is the Python-emitted JSON string `[plan_revision,"step:<id>"|"rev:<round>",null|[wave,slot,stepId]]`, not a plain step string. The adapter validates revision/lane consistency, sequential ordinals, binary result/quality agreement and a consistent positive ceiling no greater than the configured budget (a revised scope can have less remaining allowance); ambiguous or malformed chains never become replay worlds. Independently valid terminal delivery facts remain available when attempt binding fails. `run.json.demo:true` excludes the entire run independently of resume handling. Clean approval resumes require explicit `run_resumed.data:{gate,decision:"approve",has_feedback:false}` from the upgraded runner; bare legacy/unknown resumes, feedback, rejection and suspension remain excluded from autonomous evidence. No feedback text is stored in this metadata. Old `check_finished` events cannot reliably bind checks to parallel step attempts: **legacy histories contribute only explicit terminal structural observations, never invented attempt worlds**. Failed attempts are not delivered changes. Without selected-check recipes per event, replay/adoption abstains when any required final-scope check exists or no required step check exists. Otherwise cohorts hash required step-check IDs, kinds, argv, timeouts and scopes; current runtime configuration must match exactly.

Both collectors use the same project-local history reader. It checks up to 10,000 chat entries and a combined 10,000 archived Team and Pipeline entries, plus each chat's current Team journal. A journal has a 10,000-event and 2 MiB limit. Metadata files have a 256 KiB limit. The 16 MiB collection budget includes chat metadata, malformed bytes and each journal read. Digests are checked separately at critical boundaries. The reader rejects redirected, linked, nonregular and changing files. A bad chat does not hide healthy siblings.

The collector spends its byte budget on recently modified histories first. Modification time is a hint. Reflection ranks decoded runs by terminal instant across time zones. It can miss a newer run outside the budget, for example after copying an old archive. Coverage warnings indicate gaps. Structural collection emits at most 512 episodes before deduplication and snapshot limits.

Idle detection has its own complete scan, up to 10,000 chats and runs per directory. It checks Team ownership and state (including legacy Hives), Pipeline terminal statuses, live Registry controllers and recovery blockers. Unreadable, unsafe and over-limit inventories defer work. Imported legacy Hives outside the canonical chat location never supply evidence.

Task diversity uses SHA-256 of original tasks; raw tasks, prompts, log/check outputs and agent prose never become durable **structural** Dreaming memory. Descriptions come from fixed allowlisted structural outcome templates, not diagnostic strings. Source references and digests remain visible. The original histories may still contain sensitive material; Dreaming does not sanitize or delete those originals. Local hashes/paths are provenance, not anonymization or a security boundary against another process with write access.

## Consolidation and replay

Light deduplicates by source identity/digest. Repeated sweeps do not add evidence. REM groups deterministic outcomes. Deep uses relevance .30, frequency .24, distinct-task diversity .15, recency .15, multi-day recurrence .10 and richness .06; defaults require score .65, two recalls and two distinct task digests.

Replay compares the incumbent and retry caps 1–5 within the existing operator ceiling on the **same** frozen cohort. Score is `Q - 0.05*N + 0.02*N/max(1,rounds)`; quality is the recorded binary evaluation, not model judgment. At least three complete eligible worlds, known continuations, strict objective improvement and no per-world quality regression are required. Ties keep the incumbent. Unobserved continuation remains unknown; it is never synthesized as success or failure.

Learning is not application. `applyPolicy:false` is independent of background `enabled:false`. For Pipeline, opt-in application fixes `min(operator ceiling, learned cap)` once at the next real run start, only for an exact engine/ceiling/evaluator cohort, adjusting `max_step_attempts`. It cannot increase limits, change tools/models, remove required steps/checks, grant permissions, approve plans/deliveries or waive gates. **Dreaming no longer lowers the Team cycle limit**: Team runs do not apply a learned failed-cycle cap. Their progress check and milestone token budget decide when to ask the human, with `maxFailedCycles` retained as the configured safety cap (default 12); see [EVENTS.md](EVENTS.md#adaptive-milestone-cycles-additive-v1). Team structural observations, replay and advisory memory remain available, but do not retune this limit. Explicit user ceilings remain upper bounds. Active/resumed runs are not retuned.

## Storage, scheduling and advisory context

Bounded JSON at `<data>/projects/<id>/dreaming/state.json` holds the authoritative record and one exact rollback preimage. After validating the targets, the library atomically replaces the state before refreshing `MEMORY.md`, `NOTES.md` and `DREAMS.md`. A post-commit cleanup or projection failure produces `cleanupWarning`. Read the saved status before deciding what to do. These projections stay out of the workspace. Status, preview and empty first sweeps do not save memory. Corrupt state blocks writes.

The Registry server checks the schedule once a minute. Disabled projects avoid history scans on the timer. Enabled projects sweep when due (default 360 minutes, range 15–10080) only while all chats are idle. Suspended or waiting Pipeline runs, Team ownership and recovery blockers prevent a sweep. Disable retains the current memory. Scheduling needs the Registry server running. Closing it clears the timer and cancels owned jobs.

At next-run planning, sources are revalidated against live digests. Stale memory and policy proofs are excluded. Team's Dreaming source is capped at 6000 characters before context packing; at the default budget the pack's memory share is 2000 characters and grows with larger budgets. The context system places it in the advisory memory layer within the recipient model's estimated-token budget, using only space left after this chat and sibling context; the layer may be shortened or dropped. The legacy fallback retains the combined 8000-character thread-context bound and drops memory as a whole rather than cut the newest same-chat run. Pipeline preserves schema 1 and adds optional `project_memory:[{id,text,sources:[string]}]` (at most 16 entries, 400 characters per text, three references per entry, 6000 serialized characters overall). Memory-only history uses `runs:[]`, never fabricated past runs; without a wire `budget`, complete history stays within 32768 UTF-8 bytes. With `budget` (`H = history_bytes`, `C = context_bytes`), Node uses at most `max(32768, H + C)` bytes and Python accepts at most 262144 bytes; planner history allowance is `min(H, max_prompt_bytes // 4, room)` instead of the legacy `min(12000, max_prompt_bytes // 8, room)`. See [PIPELINE.md](PIPELINE.md#cross-run-continuity). Under pressure memory yields before historical plans/tasks/outcomes. Current task, fresh evidence, approvals and mandatory checks remain authoritative. Failure to load optional Dreaming context or policy (including corrupt/unsafe authority while disabled) does not prevent an ordinary new Team/Pipeline run: both memory and learned policy are discarded, configured retry ceilings and all gates remain intact, and a fixed safe warning is exposed as Team control `dreamingWarning` or Pipeline start-response `dreamingWarning`. Unrelated run/configuration errors still fail normally. Explicit Dreaming status/preview/sweep/settings/rollback operations continue to report corrupt authority fail-closed.

## CLI

```text
node bin/scranton.js dreaming status --data DIR --project ID --json
node bin/scranton.js dreaming preview --data DIR --project ID --json
node bin/scranton.js dreaming run --data DIR --project ID --json
node bin/scranton.js dreaming on --data DIR --project ID
node bin/scranton.js dreaming off --data DIR --project ID
node bin/scranton.js dreaming rollback --data DIR --project ID
```

`SCRANTON_DATA` may supply the data directory. Status/preview are nonmutating, run performs one explicit sweep, on/off only change scheduling, rollback restores the latest preimage. No policy/interval CLI flags are implemented; use the settings API/UI. JSON results share the HTTP payload, including phases, counts, candidates, memory provenance, replay comparisons, diary and limitations.

## Registry HTTP

All routes require the existing loopback peer, local Host, exact Origin when supplied and `X-Scranton-Client: 1` guards. POSTs require JSON objects <=262144 bytes and reject extra fields. Errors are safe `{error:string}` payloads; Single mode returns 409 `single_mode`.

| Route | Body | Result |
|---|---|---|
| `GET /api/projects/:id/dreaming` | none | status |
| `POST /api/projects/:id/dreaming/preview` | `{}` | read-only preview |
| `POST /api/projects/:id/dreaming/sweep` | `{}` | saved sweep |
| `POST /api/projects/:id/dreaming/settings` | `{enabled?,intervalMinutes?,applyPolicy?}` | saved status |
| `POST /api/projects/:id/dreaming/rollback` | `{}` | restored status |

The status includes `revision` (64 lowercase hex characters) and `undo` (null or a summary of the last preimage). Supply `If-Match: "dreams-<revision>"` on any POST, including proposal actions. Stale revisions return 412. A malformed validator returns 400. Older clients may omit the header. The drawer uses revisions, preserves unsaved drafts on conflicts and asks for confirmation before enabling scheduled paid proposals or restoring settings that do so.

All structural-route successes return 200 and the frozen version-1 status payload. Settings booleans are strict; intervals are integers 15–10080. There are no arbitrary-path or command-execution endpoints. Preview is a proposal, not saved memory.

## Integration checks

Focused Node tests cover source privacy/provenance, legacy abstention, exact cohorts, source revalidation, policy opt-in/ceilings, HTTP guards and busy states, CLI, runtime argument/config snapshots, memory-only history, idle scheduling and shutdown. These are synthetic filesystem/fake-process checks, not real-model continuation, native desktop lifecycle or measured coding-quality improvement. Run affected suites serialized under the project test lock before a full combined gate.

Under retention pressure, promotion timestamps, exclusion labels and diary counts can be approximate. A nearly full legacy record can reject a change if there is no room to retain its exact rollback preimage. Keep a backup for recovery from power loss, filesystem faults and incompatible writers.

## Claude-inspired optional reflection

This is inspired by selective transcript-grounded consolidation, not a claim to implement a public Claude Code `/dream` command. Official Code docs document auto memory and `/memory`; the research snapshot found no documented public `/dream`. A third-party extracted consolidation prompt is not availability or trigger proof. Managed Agents Dreams is a **different product**, with an asynchronous billed output-store workflow. Sources and confidence boundaries: [CLAUDE_CODE_DREAMING_RESEARCH.md](CLAUDE_CODE_DREAMING_RESEARCH.md).

Reflection sends **redacted historical excerpts to the selected authenticated provider/model** and may consume paid tokens or subscription quota. Redaction is best effort, not anonymization. Review source histories before enabling this for sensitive projects. The adapter selects at most four recent completed non-demo/internal runs, at most eight signals and 2500 text characters per run (10000 overall), at most 1500 per signal. Short signals keep their full text and leave their unused share to longer ones. Recent agent exit codes are folded into the single terminal-status outcome. Human feedback/corrections precede original tasks; assistant replies are explicitly separate from recorded terminal/check/process outcomes. Team runs also contribute up to two gate reports (`cycle_result.reason`: the last failed one and the final one) as assistant-role claims, since runs without conversation mode have no final reply. No raw tool bodies, check output, checkpoints or source code are collected. Pipeline gate comments are not present in the safe journal projection and are not recovered from checkpoints. Unsafe, redirected, missing, malformed and over-limit artifacts are excluded with fixed safe limitations. Provenance hashes describe original artifacts, not redacted strings; quotations must match the actual supplied redacted signals. A quote proves availability, **not truth or semantic support**. Unknown secret formats can remain.

Team reflection run/signal identities and attempt fingerprints do not change when the recorder archives the latest live journal. Provenance uses the canonical project/chat `hive/runs/<originalRunId>/events.jsonl` locator; the service resolves only that location or, while absent, the same chat's fixed live `hive/events.jsonl`. All rows must match the original run identity and terminal sequence, and the exact original SHA-256 is rechecked. A changed or unsafe existing archive invalidates the note without falling back or searching matching copies elsewhere. Links and hardlinks are refused. No original history is rewritten. Missing optional Pipeline reply files do not imply incomplete coverage; malformed replies do. The privacy disclosure above remains applicable even when adapter coverage is complete.

Settings add `reflectionEnabled:false`, `reflectionModel:null` (provider/model string), `reflectionMaxOutputTokens:2048` (256–4096), and `reflectionTimeoutSeconds:60` (10–60). Manual propose requires a selected authenticated catalog model even if automatic reflection is disabled. One fresh tool-less completion has at most 16000 input characters across system+user, 8192 output characters, the configured output-token cap and a hard maximum 60-second deadline. Characters are not tokens; usage/cost is reported only when known, never inferred as a dollar estimate.

Reflection uses `tools/dreaming-complete.js` in a bounded child process with Scranton's own LLM clients and credential store, no tools or agent session. `tools/completion-client.js` validates the API output-token cap before inference; unsupported payload paths fail closed. Input/output, stream and time limits above still apply. Authenticated catalogue presence does not establish endpoint compliance or live-provider compatibility; automated checks use fake providers.

Automatic generation requires both scheduling flags, a configured authenticated model, an idle project, fresh input and no pending proposal. The server rechecks the project and revision after model lookup. Generation can incur charges even on failure. Only an explicit manual request can retry the same input after a failed, interrupted, timed-out or cancelled call, at most once while capacity remains. A successful proposal, rejection or no-change result closes that input. Rollback retains all attempt accounting. Further generation stops at 64 entries.

A local run start signals the active transport immediately. Other processes can request cancellation through a job-specific marker checked every 100 ms. A full activity scan runs about once a second during generation, as well as at admission and settlement. Event-loop stalls can delay these checks. Shutdown drains owned transport cleanup within the call deadline. An on-time reply gets a separate bounded five-second window to acquire the commit lock.

State and generation use separate SQLite gates outside removable project history. No state lock spans a model request. The job lease also interlocks project removal across current CLI and Registry processes. A writer rechecks project membership. A v2 owner marker is reclaimable only after acquiring its gate. An interrupted attempt is visible on the next read. An older process can still recreate deleted paths. Stop earlier builds before upgrading. For legacy, partial or unknown locks, close every owner, back up the data and verify exclusive access before offline recovery. Never remove a live marker.

Review typed `user`, `feedback`, `project` and `reference` notes with actual before/after, reasons and source quotations. A run number marks each new group of excerpts, without revealing the run ID. `refs` is the number of source files a quote consumes. A Pipeline quote can consume all three. New requests mask known credential shapes and values before taking bounded prefixes, including in the provider copy of older notes. This does not rewrite existing stored records. Use care with sensitive content.

The reducer validates each candidate in a reply of at most 12 operations. Unsupported targets, quotes and types cannot enter memory. It ignores unchanged replacements and neutral remove/re-add pairs. It chooses the largest compatible set by operation count, breaking ties in model order. Both the final 16-note, 16 KiB memory limit and space for the pending review inside the 512 KiB state apply. A later explicit merge or removal may free room for an earlier addition. The selector never invents removals. When suggestions are omitted, review the actual remaining changes carefully, especially deletions. The original model summary may describe omitted changes.

The proposal is staged in `proposal.json` and matched to the authoritative state. Only an explicit Apply with the exact ID adopts it. Reject discards it. Apply repeats strict validation of the base, source fingerprint and exact quotes. Changed source selection can invalidate an older proposal. Rejection remains possible. Accepted notes are revalidated for advisory use within the combined 6000-character context limit described above. No prior approvals or tool permissions carry forward.

Additional routes (same guards and strict JSON bodies as above):

| Route | Body | Result |
|---|---|---|
| `GET /api/projects/:id/dreaming/proposal` | none | reflection status |
| `POST /api/projects/:id/dreaming/propose` | `{provider?,model?}` | 202 complete status after synchronous preflight |
| `POST /api/projects/:id/dreaming/proposal/apply` | `{proposalId}` | 200 complete status |
| `POST /api/projects/:id/dreaming/proposal/reject` | `{proposalId}` | 200 complete status |
| `POST /api/projects/:id/dreaming/cancel` | `{}` | 200 complete status |

GET status includes `reflection:{state,jobId,startedAt,finishedAt,error,usage,proposal,memory,limitations}`. States are idle/running/ready/failed/cancelled. Settings also accepts the four reflection fields. Propose uses provider+model, a combined model string, or the configured model; invalid prerequisites return 400/409, never a misleading 202. A 202 means job accepted, not model compatibility, completion or memory adoption. Background rejection is caught; poll status for completion/failure.

CLI: `dreaming propose [--provider P --model M]` awaits the result; `dreaming apply --proposal ID`, `dreaming reject --proposal ID`, `dreaming cancel`, each with `--data DIR --project ID` and optional `--json`. Existing `dreaming run` stays deterministic. These offline integration tests do not establish live provider compatibility or improved coding quality.

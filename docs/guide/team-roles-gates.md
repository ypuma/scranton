# Team roles and gates

Configure the Team workflow and understand what gets reviewed, retried, and integrated.

[Back to the README](../../README.md)

## Parallelism, verification, and integration

Team defaults to Scranton's durable agent loop, up to three active milestone pipelines, private Git worktrees, and the Scranton OS sandbox. Instances are named `michael`, `dwight-m1`, `angela-m1`, and so on; the dashboards show them as Planner, Developer · m1, and QA Tester · m1 (see [built-in roles](#built-in-roles-gates-and-system-prompts) for every name and id). Role names alone do not identify a chat recipient when work is parallel. Parallel milestones do not see each other's changes, and their agents are told so. When all milestones pass, the QA Tester checks the combined result once, unless a later milestone already built on all of them; if that check fails, the run ends `partial`. Markdown mailboxes in the Hive and controlled instance chat connect the roles; final status keywords drive handoffs.

A plan declares `dependsOn`. Omitting it makes the milestone depend on its predecessor; `[]` means independent. Unknown, self, or cyclic dependencies are rejected. A dependency is satisfied only by successful verification **and safe integration**. Skipped or failed prerequisites do not release successors.

Scranton makes a private shadow repository even for dirty, uncommitted, or non-Git workspaces. `<hive>/isolation/` records the run's isolation location; on Windows the repository and worktrees normally live under `%LOCALAPPDATA%\Scranton\iso\<token>`, not in the Hive. On POSIX the Hive-local location is preferred when the path budget permits. See [isolation storage and cleanup](../ISOLATION.md#dateistände-und-sichere-übernahme). The user's repository is not used for internal branches or commits; HEAD, index, and history stay intact. Ignored dependencies/build outputs and known credential files are excluded. Install needed dependencies inside the private checkout. These exclusions are not a complete secret scanner.

After `[TASK_COMPLETE]`, the QA Tester verifies a separate worktree made from exactly the Developer's snapshot. Only the developer snapshot that passed every gate can be integrated. Integration is serialized and compares target files with the original baseline; overlapping user edits are reported as conflicts rather than overwritten. Diagnostic worktrees are retained. Back up the workspace before real tasks; a worktree is not a backup.

**Retry is not a rebase.** The developer worktree keeps its immutable baseline, so the same conflict may recur. Abort, resolve the conflict deliberately outside the run and start fresh, or skip the milestone. Do not automatically delete user work or diagnostic artifacts. See [restore points and undo](restore-points.md).

## Built-in roles, gates, and system prompts

The built-in agents are shown under their role names. Commands, config, environment variables, and prompt files use their ids. The first five are the Team roles; the Assistant works only alone, in [task chats](tasks.md) or through `scranton agent pam`, and is never a Team or Pipeline role or a gate:

| Name | What it does | id | Where the id is used |
| --- | --- | --- | --- |
| Planner | Breaks the request into milestones, judges progress when a milestone fails and, in a chat, writes the final reply. | `michael` | config `agents.michael`, `SCRANTON_MICHAEL_*`, prompt file `michael.md` |
| Developer | Implements one milestone at a time and fixes what the checks report. | `dwight` | config `agents.dwight`, `SCRANTON_DWIGHT_*`, prompt file `dwight.md` |
| Code Reviewer | Reviews each milestone's changes for defects, regressions and test coverage. Never edits the project. | `oscar` | `--gates`, config `agents.oscar`, `SCRANTON_OSCAR_*`, prompt file `oscar.md` |
| Security Auditor | Audits each milestone's changes for exploitable weaknesses. Never edits the project. | `hank` | `--gates`, config `agents.hank`, `SCRANTON_HANK_*`, prompt file `hank.md` |
| QA Tester | Runs the tests and the program against every acceptance criterion. Never edits the project. | `angela` | `--gates`, config `agents.angela`, `SCRANTON_ANGELA_*`, prompt file `angela.md` |
| Assistant | Works alone in a task chat: investigates, troubleshoots and configures this computer as one instruction asks; ends with `[TASK_COMPLETE]` or `[BLOCKED]`. | `pam` | `scranton task`, `scranton agent pam`, config `agents.pam`, `SCRANTON_PAM_*`, prompt file `pam.md` |

Before 2026-11-24 these agents were shown as Michael, Dwight, Oscar, Hank, and Angela. Only the names changed: saved runs and existing configs keep working, and text an older run already wrote (handoff summaries, reports) keeps the first names.

Gate roles are instructed not to modify files; their shell can still write and their private checkouts are never integrated. The engine defaults to the QA Tester alone for compatibility. To add code and security review before QA:

```powershell
node bin/scranton.js run "Review and implement the change" --gates "oscar+hank,angela"
node bin/scranton.js demo --scenario changes_once --gates "oscar,hank,angela" --delay 0
```

Equivalent config: `"workflow": {"gates": [["oscar", "hank"], ["angela"]]}`. A comma separates sequential stages; a plus joins concurrent gates. Each role may appear once; empty stages are invalid. Parallel results are evaluated in list order. One failed stage produces a combined report for the Developer and counts as one failed cycle. `[BLOCKED]` or infrastructure failures pause after the whole stage finishes; Retry repeats only that stage. Integration follows only after every gate passes. Automatic also applies in Docker. The Code Reviewer and the Security Auditor accept `SCRANTON_OSCAR_PROVIDER`, `SCRANTON_OSCAR_MODEL`, `SCRANTON_OSCAR_THINKING` and their `SCRANTON_HANK_*` counterparts.

Custom prompts are scoped to the data directory: `<hive>/prompts/<role>.md` or `<data>/prompts/<role>.md` in Registry mode. Precedence is explicit `agents.<role>.skill`, saved prompt, then built-in prompt. Frontmatter is removed. The workflow receives the resolved run snapshot; Docker gets no prompt mount. Edits apply to subsequent runs. Events record source and SHA-256, not prompt text. See [Control API §9](../CONTROL.md#9-roles-gate-workflow-and-custom-prompts).

## Custom agents and models

Under **Agents**, create up to twelve custom reviewers with a name, title, handoff instruction, allowed read tools, and unique success/failure keywords. Each agent has an editable system prompt. Without a saved prompt, Scranton generates a starter from its current definition; resetting restores the starter. The Planner and the Developer remain fixed roles with configurable models and prompts. Custom agents are gates, not additional developers.

Model and Thinking are saved per agent in `agents.json` under `--data` or `--hive`. In every Team sandbox mode precedence is run selection, environment, `scranton.config.json`, `agents.json`, then Automatic. Environment- or config-pinned fields are locked in the editor. Thinking levels are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`.

```powershell
node bin/scranton.js agents --data .scranton-data
node bin/scranton.js agent set-model seclint --provider openai --model MODEL_ID --thinking high --data .scranton-data
node bin/scranton.js agent remove-model seclint --data .scranton-data
node bin/scranton.js run "Review the changes" --gates "oscar+seclint,angela" --hive hive
```

Create `seclint` first via **Agents** or `POST /api/agents` in the same data scope as the command. The last example uses Single-Hive mode, so define it in `hive` to use that example; the preceding model commands use `.scranton-data`. For a Registry run, also select the project/thread. Custom IDs contain 2–20 lowercase letters or digits, start with a letter, and have no hyphens. Updates affect the next run only. Invalid manual entries are skipped and reported under **Agents** and by `doctor`. See [Control API §10](../CONTROL.md#10-custom-agents-and-persistent-agent-settings).

## Circuit breaker and human decisions

A milestone keeps cycling while it makes progress. After a failed cycle, Scranton first checks without a model call: did the Developer deliver the same file state (`no_change`), or did the complete failure report repeat (`repeat`, ignoring case and whitespace)? Digits are preserved: “5 tests failed” differs from “3 tests failed.” Either rule counts as a stall. Otherwise the Planner compares up to the last four cycles with the acceptance criteria and assesses whether the previous issue is resolved or clearly narrowed. Rewording or alternating variants of the same problem, or a failed progress check, also count as stalls.

Scranton asks for feedback, retry, skip, or abort once any threshold is reached:

| Trigger | Flag | Environment | Config | Default |
| --- | --- | --- | --- | --- |
| Consecutive cycles without progress | `--max-stalled N` | `SCRANTON_MAX_STALLED_CYCLES` | `maxStalledCycles` | `2` |
| Milestone agent tokens since the last human decision | `--milestone-tokens N` | `SCRANTON_MILESTONE_TOKEN_BUDGET` | `milestoneTokenBudget` | `500000` (`0` disables) |
| Failed cycles since the last human decision, as a safety cap | `--max-cycles N` | `SCRANTON_MAX_FAILED_CYCLES` | `maxFailedCycles` | `12` |

Flags override environment, then `scranton.config.json`, then defaults. HTTP fields are integer `maxStalledCycles` (1–10), `milestoneTokenBudget` (0–20000000), and `maxCycles` (1–50). See [Control API](../CONTROL.md).

A progress verdict resets the stall count; feedback or retry resets stalls, failed attempts, and the token window. While any milestone waits, no new milestone starts; active pipelines continue. Scheduling resumes immediately after the decision, while dependents still wait for successful prerequisites. Skip is explicit, including opt-in automatic skip with `--on-breaker skip`. `[BLOCKED]` and infrastructure errors go directly to a human after all gates in the stage finish and do not count as failed cycles. Human questions are serialized. Abort affects all active processes.

### File-based decisions

With `--on-breaker hive`, Scranton publishes `<hive>/human/request.json` while waiting. It contains `v`, `runId`, `requestSeq`, `milestoneId`, `title`, `reason`, `options`, and `ts`. Copy `runId` and `requestSeq` unchanged and choose from `options`; no need to read `events.jsonl`. Write `<hive>/human/response.json` atomically (temporary file, then rename):

```json
{ "v": 1, "runId": "run-id", "requestSeq": 42, "decision": "feedback", "feedback": "Please test the missing criterion.", "ts": "2026-11-08T12:00:00.000Z" }
```

Use `v:1`, a matching run ID and sequence, and an ISO timestamp. `feedback` needs nonblank text, at most **16000 characters**. Other decisions are `retry`, `skip`, or `abort` if listed. Scranton archives the response and removes the request when waiting ends. A hard crash can leave the request behind; successful recovery removes it. See [file-based human answers](../CONTROL.md#1-file-based-human-answers-the-hive-stays-the-communication-layer).

## Lead mode

```powershell
node bin/scranton.js run "Add CSV export and tests" --lead
node bin/scranton.js demo --lead --scenario flaky --delay 0
```

In a normal Team run the order of work is fixed code: the Planner plans once, and each milestone then goes from the Developer through the gates to integration. In lead mode the Planner stays in charge for the whole run as one session, the main orchestrator. It publishes the plan, hands each task to the Developer and the gates, reads their reports, decides what happens next, and writes the final report.

Enable it with `--lead`, `execution.lead: true`, or `SCRANTON_LEAD=1`. `--no-lead` and `SCRANTON_LEAD=0` turn it off; the default is off. It cannot be combined with `--no-plan`, and the standalone `agent` command does not use it.

The orchestrator steers with five tools:

| Tool | What it does |
| --- | --- |
| `plan_set` | Publishes the milestones (at most 7). Later calls revise milestones that have not started, at most 10 times; started and finished milestones cannot change. |
| `delegate` | Runs 1 to 12 tasks at the same time and returns every report. A task names the Developer or a gate, a milestone, a message, and whether to continue that agent's session or start a fresh one. A gate task without a milestone checks the result integrated so far. |
| `milestone_finish` | `passed` integrates the Developer's delivery into the workspace. `skipped` and `failed` close the milestone with a reason. |
| `ask_human` | Pauses for a human decision: feedback, retry, skip, or abort. |
| `team_status` | Returns the plan, each milestone's state, and each agent session with its context use. |

### What the harness still enforces

The orchestrator decides the order of work. These rules stay in code and it cannot bypass them:

- **Gates before integration.** `milestone_finish` with `passed` is refused until every configured gate has passed on the Developer's latest delivery. A new delivery invalidates earlier passes. Stage order is not enforced: the orchestrator may run the gates of a milestone together or one after another.
- **Dependencies.** A milestone can be delegated only after its prerequisites have passed. After a prerequisite is skipped or failed, its dependents can run only if the orchestrator revises the plan.
- **Isolation.** Worktrees, the sandbox, access requests, and tool approvals work as in every Team run. Gate checkouts are never integrated.
- **Circuit breaker.** Before each Developer task the harness checks the milestone against the same three limits as above (stall, token budget, cycle cap) and asks a human when one is reached. Stalls come from the two rules without a model call only (`no_change` and `repeat`); there is no separate progress check, because the orchestrator judges progress itself.
- **Parallelism.** At most `--parallel` Developer tasks run at once. Gate tasks are not limited.

`[BLOCKED]` reports and agent infrastructure failures go back to the orchestrator as task results instead of straight to a human. It can send a new message, retry, or call `ask_human`.

If the orchestrator ends its turn while milestones are still open, the harness asks it twice, in the same session, to finish them, and then closes the leftovers as skipped; the run ends `partial`. If the orchestrator itself fails (a model error, or its limit of 300 turns), a human decides: retry continues its session, feedback continues it with the text, skip ends the run as it stands, abort aborts.

### Sessions and context

- **The orchestrator** is one session with no time limit. Automatic compaction bounds its conversation, and `team_status` lets it find its place again afterwards. Its own checkout shows the project as it was when the run started.
- **Delegated agents** have one session per instance (`dwight-m1`, `angela-m1`). With `session: "continue"`, the next task starts from the stored conversation of the previous one plus the new message, under the same session ID, so a provider's prompt cache can keep hitting. `session: "fresh"` starts a new conversation that knows only the milestone text and the orchestrator's message. The Developer continues by default. Gates start fresh by default, so each delivery is checked without assumptions carried over from the last one; the orchestrator can continue a gate's session for a narrow re-check. `execution.persistentSessions: false` makes every delegated task fresh. Outside lead mode every invocation starts fresh, whatever that setting says.
- **What each agent is told.** The Developer gets the orchestrator's message followed by the milestone's title, description, and acceptance criteria. A gate gets the usual handoff (changed files and their contents in worktree mode) followed by the orchestrator's notes.
- **What the orchestrator sees.** Each task result carries the agent's final keyword and report (cut to 6000 characters, head and tail), the changed files, the tokens the milestone has used, and the session's context use: tokens in its last model request, the model's window, and the percentage.

In conversation mode the orchestrator's final message is the reply; there is no separate closing report, and a question that needs no changes is answered directly. The automatic combined check of parallel milestones does not run; the orchestrator can ask a gate for one.

The orchestrator makes one model call per step, at least three per milestone, and every report it reads stays in its conversation until compaction. Lead mode has been verified with the scripted provider only. Its token cost against a normal Team run has not been measured with a real model.

## Conversation mode

```powershell
node bin/scranton.js run "How is this codebase organized?" --conversation
node bin/scranton.js demo --scenario question --conversation
```

The CLI shows role messages and a separate reply at the end. The Planner can answer a question directly without a plan or milestones. After a planned task, it writes a closing report; on failure or timeout a deterministic summary replaces it. The demo illustrates the question path without a model call.

The engine and CLI default to off (`--no-conversation`); enable it with `--conversation`, `execution.conversation:true`, or `SCRANTON_CONVERSATION=1`. The web UI sends `conversation:true`. In Registry mode, earlier replies can enter [bounded follow-up context](projects-chats-context.md#context-system), not a full transcript. Replies are untrusted text; no extra tools or grants are enabled.

Only in conversation mode does the Planner's staged prompt get an extra section for planning, answering, or reporting. Stored prompts are unchanged. Failed report text remains visible as an agent message. The CLI and terminal dashboard remove control and bidi characters from messages; large suppressed terminal messages do not push visible events out of the event tail.

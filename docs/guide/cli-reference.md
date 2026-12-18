# CLI reference

Use the Team CLI, inspect durable workflow streams, and recover interrupted ownership safely.

[Back to the README](../../README.md)

## Interactive session

Run `node bin/scranton.js` (or `scranton`) with no arguments in a terminal to open a full-screen session in the current folder, like a chat in the desktop app. Each message is one run of `scranton pipeline` (or `scranton run` for the Team engine) in the same chat, and its output streams into the transcript. Without a terminal (piped input or output), `scranton` with no arguments still prints the short help.

- **Project and data.** The session uses the desktop app's data folder (or `--data DIR`, or `SCRANTON_DATA`) and the project whose workspace holds the folder (`--workspace DIR` to pick another folder). Opening a session registers nothing; the first message registers the folder as a project if it is not one yet. `--project ID [--chat ID]` continues a project or chat. `--ascii` draws without Unicode box characters. Run options such as `--gates` or `--yes` belong on `scranton run` and `scranton pipeline`.
- **Engine.** Each project message selects its engine independently. Pipeline can answer a question directly in the chat or propose an implementation plan. Requests for parallel milestones, specialist review gates or agent coordination select Team. Other requests use Pipeline when available and Team otherwise. Both engines receive bounded history from the same chat. For one-shot use, run `scranton auto "<request>" [--project ID --chat ID]`. Pass `--yes` to approve Pipeline gates without a terminal.
- **Saved goal.** Start one with `/goal <objective>`. The welcome screen and `/status` show an unfinished goal. Use [`/goal status`](#goal-mode) for the evidence and next step. `/chats` labels goal chats so you can distinguish them from ordinary conversations.
- **Session views.** Press Ctrl+P, type a view name, and press Enter to open Chat, Thinking, Activity, or Usage. Esc closes the picker. You can switch views during a run and keep your draft. To answer a running command from another view, press Enter to return to Chat, then Enter again to send. At the idle prompt you can also type `/chat`, `/thinking`, `/activity`, or `/usage`. Team and Task chats show reasoning as the provider emits it and keep recorded blocks after the run. Activity shows each agent’s current or last tool. Pipeline shows its published plan in Thinking and its phases, completed step count, and approval gate in Activity. Usage shows the displayed run’s recorded input and output tokens, model calls, cost when available, and a breakdown by role when recorded.
- **Folders that cannot be a project.** In the home folder, a filesystem root or a folder that holds registered projects, the session registers nothing and each chat is a [task chat](tasks.md) for the Assistant (`scranton task`). `/pipeline`, `/team`, `/undo`, `/skills`, `/context` and `/dreaming` need a project folder there; on leaving, the session prints `scranton task "<instruction>" --chat C`.
- **Input.** Enter sends; Alt+Enter, Ctrl+J or a trailing `\` adds a line; a paste is inserted and never sends by itself. Type `/` to see commands and keep typing to filter them. Up and Down highlight a match, Tab inserts it, and Esc dismisses the list. Type `/git ` to see Git actions. Enter submits the input. With the list closed, Up and Down move between lines or through earlier inputs. PgUp and PgDn scroll the transcript.
- **While a run works**, whatever you type and send goes to that run: plan and delivery approvals, tool approvals and the questions a run asks a human are answered in the message composer. Ctrl+C asks the run to stop. If it does not stop, Ctrl+\ quits the session without waiting and says how to inspect what was left behind (`scranton recover` with the chat's scope).
- **Leaving.** At the prompt, Ctrl+C clears the input; on an empty input a second Ctrl+C exits, as does Ctrl+D or `/exit`. On leaving, the session prints how to continue the chat: `scranton --project P --chat C`.

Slash commands: `/help`, `/new` (the next message starts a new chat), `/auto`, `/pipeline` and `/team` (routing for subsequent messages in this session), `/chats`, `/resume <id>` (a unique id prefix is enough), `/undo` (Team restore points), `/model`, `/status` (also lists each role's model), `/clear`, `/exit`. `/doctor`, `/accounts`, `/agents`, `/agent set-model|remove-model`, `/projects`, `/skills`, `/context` and `/dreaming` run the matching command, scoped to this project and chat when you give no `--data`/`--project`. `/login`, `/logout` and `/provider` leave the full-screen view while they run, then return after Enter.

**Models per role.** `/model` opens a selector: pick a role (or "All roles"), then a model of a signed-in provider or Automatic (type to filter), then a thinking level (skipped for models without reasoning). Up/Down and PgUp/PgDn move, Enter selects, Esc or Left goes back, Ctrl+C closes. The text form does the same without the panel: `/model <role|all> PROVIDER/MODEL [THINKING]` or `/model <role|all> auto`, where a role is its id or name, or an unambiguous prefix (`dev`, `qa`, `planner`); `default` as THINKING clears the level. The choice is saved per role, the same setting as the desktop app's Agents panel and `scranton agent set-model`, and applies from the next run in both engines: Pipeline steps take the Planner's (plan), the Developer's (implement) and the QA Tester's (review) model; the gates are Team only. A model pinned by the environment or `scranton.config.json` cannot be changed here; "All roles" skips it and says so.

## Project Git

Open the **…** menu beside a project in the desktop sidebar and choose **Git**. Select a path to preview its changes. A partially staged file appears in both lists. Press the arrow keys to move between paths and Escape to leave the preview. Stage the files you want, choose **Review staged diff**, enter a message and select **Commit staged changes**. Command+Enter on Mac or Ctrl+Enter also commits from the message field. The filter only changes the list. Every staged path counts toward the commit, even if hidden. If the branch or staged content changes, refresh and review again.

Select a hash in **Commit history** to see its message and patch. **Ask about commit** sends your question and up to 24 KB of that commit to the Planner’s configured model. It uses the same account as the Planner and requires no agent run or open chat.

In the terminal session, use the same operations with `/git`. From the shell:

```sh
scranton git status
scranton git stage "src/parser.js"
scranton git diff staged
scranton git diff staged "src/parser.js"
scranton git diff unstaged "src/parser.js"
scranton git diff untracked "notes.md"
scranton git commit "Handle empty input"
scranton git log
scranton git show HEAD
scranton git ask HEAD "How does this change handle empty input?"
```

Git operates on the repository rooted in the current folder, `--workspace DIR`, or the workspace registered under `--project ID` (optionally with `--data DIR`). A project can be a linked worktree. Choose **Initialize repository** or run `scranton git init` to create a repository in a new project. Git must be on PATH. Commits use Git’s configured author, signing settings and hooks.

Use `unstage <path>` to remove a file from the index while keeping its edits. `diff` shows unstaged tracked changes. `log` lists 30 commits at a time and prints the offset for the next page. Both `show` and `ask` accept a full or abbreviated commit hash. Large patches are marked where the excerpt ends.

## Commands and engines

The composer and terminal preview the automatic choice as you type. “Pipeline if available” means Scranton has yet to check the local engine. A Team-specific request skips that check. To see the decision and its reason from the shell without starting a run or registering a project, use `scranton auto "Split this into parallel milestones" --explain`. Add `--json` for `engine` and `reason`.

| Command | Engine | Works in |
| --- | --- | --- |
| `scranton auto "<request>"` | [Automatic selection](pipeline.md#which-engine-to-use) between Pipeline and Team | a project |
| `scranton pipeline "<task>"` | Pipeline: plan, edit, check, review, delivery approval | a project (the folder is registered once) |
| `scranton goal "<objective>"` | Team milestones and final QA against a saved objective | a project (the folder is registered once) |
| `scranton run "<request>"` | Team: Planner, Developer, gates, milestones | a project (`--data --project`) or `--workspace` |
| `scranton task "<instruction>"` | Task: the Assistant alone, earlier turns of the chat as context | no project; a private folder per chat, the computer through access requests ([Tasks](tasks.md)) |
| `scranton agent <id> "<task>"` | One agent alone, changes kept private | `--workspace` or a project |

## Personal MCP servers

Use `scranton mcp list` or `scranton mcp path` to inspect settings. Pipe a single JSON server definition to `scranton mcp add NAME`. Use `scranton mcp test [NAME]` to verify Code Mode and discover tools. Manage servers with `scranton mcp enable NAME`, `disable NAME` and `remove NAME`. Each command supports `--json`. See [Code Mode for MCP](code-mode.md) for examples, personal credentials and permissions.

## Goal mode

From the target project folder, give Scranton an outcome QA can check. The Planner splits the work into milestones. Once they pass, the QA Tester checks the integrated project against the original objective. Only a passing final verification completes the goal. A goal has its own Team chat and keeps the configured gates, sandbox, approvals and milestone limits. If the gate list omits the QA Tester, Scranton adds that gate.

```sh
scranton goal start "Preserve quoted fields and embedded newlines in CSV exports. Add regression tests." --expect-test "quotes=exports quoted fields" --expect-test "lines=preserves embedded newlines" --goal-tokens 250000
scranton goal status --json
scranton goal resume
scranton goal undo-preview
```

- **Scope.** Start from the project folder or a subfolder, or pass `--workspace DIR` or `--project ID`. The first goal in an unregistered folder registers it. Use the same `--data DIR` on each command if you keep a separate registry. Each project can have one unfinished goal.
- **Progress.** From another terminal, run `scranton goal status` for the number of passed milestones, the gates that verified them, outstanding findings, the last meaningful progress and the next step. Both status and completion show cumulative attempts and recorded tokens. Use `--json` for run IDs, reports, per-role `openChecks` on milestones and the final QA checklist. A project with no goal returns JSON `null`.
- **Evidence.** To pass, each gate must give a report and a single closing verdict on its own line. When a report includes a structured checklist, every check needs a unique ID, a status and evidence. Failed checks send the work back for repair. A blocker, invalid checklist or missing earlier unresolved ID prevents approval. A later report must explicitly recheck the same ID. Plain text reports still work when there are no unresolved IDs.
- **Required tests.** On start, repeat `--expect-test "ID=TEST NAME"` for up to 30 unique check IDs. Use the exact, case-sensitive Node test title, without the enclosing suite name. The title must be 1–240 characters. IDs allow 1–120 ASCII letters, digits, underscores, dots, colons or hyphens. The mapping stays fixed on resume. Final QA must report each ID and cite a successful shell request whose Node spec or TAP output shows that test passing. A different passing test, skipped test, suite heading, truncated result or inspection alone cannot satisfy it. A later failure of that test requires fresh passing evidence. Prefer `node --test --test-reporter=tap` and select just the relevant files. With suites, Node's default spec output can label a suite and a test identically. Scranton asks for TAP to disambiguate them. Use a single test command per request and unique titles across files. Review the assertions as well. A matching title cannot establish what the test covers.
- **Final QA tools.** A check labelled `(shell #1)` cites the first shell request during final verification. Status shows the exit code and any recognized Node test totals. A cited command that failed, was never observed or reported no passing tests cannot support a pass. `inspection only` identifies explicit inspection. `report only` means the check has no linked command. Scripted runs are labelled.
- **Desktop and web.** On the local dashboard, expand the project and choose **View goal**. See the objective, open checks, next steps and recorded usage across attempts. **Open goal chat** takes you to the conversation. Review the suggested terminal commands before running them. The Mac app includes the absolute paths to its bundled Node executable and CLI. **Preview undo** [checks the files](restore-points.md#preview-a-goal) without changing them.
- **Stop and resume.** Press Ctrl+C to stop the active attempt. A later `scranton goal resume` uses the saved plan and skips milestones whose evidence still applies. Changes to the project snapshot or gate configuration trigger gate revalidation. Scranton inspects retained Developer worktrees and carries applicable edits into fresh checkouts for QA. If edits conflict or a tool may have affected something outside the checkout, inspect the reported outcome before resuming with `--acknowledge-uncertain`. Use `--feedback "…"` to carry your findings or direction into the next attempt. Explicit Team execution flags carry forward and can be overridden on resume.
- **Goal token budget.** Optionally set `--goal-tokens N` on start. Scranton totals recorded input and output tokens for planning, development, gates and final QA across attempts and processes. It checks the ceiling before each new model request or tool call. Requests already in flight can put recorded usage over the ceiling. Status identifies missing or incomplete usage, including interrupted requests whose usage was unavailable. Use `scranton goal resume --extend-tokens N` to add to the saved limit. Milestone limits and tool approvals continue to apply.
- **Retries.** After a failing final QA report, the Team gets a repair milestone based on the findings. Further automatic repairs require a changed project snapshot and evidence that the earlier failures narrowed. Reworded findings retain their check IDs. Start and resume allow up to three attempts per invocation by default. Use `--attempts 1` to stop after one, or choose a limit up to 10.
- **Finish or retire.** Resuming a completed goal prints its result. To retire an unfinished goal, stop its active run first, then use `scranton goal abandon`. The chat and integrated changes are kept. If status shows `owned`, use the printed recovery command to inspect the previous process.

To inspect a cited command in `goal status --json`, find the check's `testResult.runId` and match its `seq` to an `agent_tool` event in that run's journal. The last ten shell requests are also in `finalQA.shell.recent`. Missing counts mean Scranton could not identify a single Node spec or TAP summary. A missing exit code can mean the tool was denied before launch. See [the verification rules](../EVENTS.md#goal-mode).

### Using goals in a session

The following examples use the current project. Use `/goal <objective>` for plain text or `/goal start [options] -- <objective>` to set a budget or limit attempts. Everything after `--` is literal, including apostrophes and option names.

```text
/goal start --goal-tokens 50000 --attempts 1 -- Fix the CLI's --help output and test it
/goal status
/goal status --json
/goal undo-preview
/goal resume --feedback "The expected help text is in docs/cli.md"
/goal resume --extend-tokens 20000 --attempts 1
```

Choose the resume action that addresses the pause. If a command outcome is uncertain, inspect it first. Then use `/goal resume --acknowledge-uncertain --feedback "What you verified"`. Use `/goal abandon` to retire the goal.

The session header and live views follow the goal's Team run. When it ends, the previous chat and engine return. `/resume <id>` opens a conversation. Use `/goal resume` to continue the saved objective. Leaving the session prints a separate inspection command for an unfinished goal.

## Run options

`node bin/scranton.js help` shows the everyday commands, `help <command>` (for example `help run`) one command with its options, and `help all` the authoritative full list. Examples below use `node bin/scranton.js`; substitute `scranton` if you linked the CLI.

| Option | Meaning |
| --- | --- |
| `--workspace DIR`, `--hive DIR`, `--config FILE` | Target folder, runtime data, configuration. Defaults: `./workspace` (`./demo-workspace` for demo), `./hive`, `./scranton.config.json`. |
| `--parallel N` | Maximum active milestone pipelines (default 3); parallel execution requires worktrees. |
| `--sandbox scranton\|docker\|host` | Default native OS sandbox, optional Docker, or explicitly trusted host. `--sandbox host` requires `--trusted-host`. No silent host fallback. |
| `--sandbox-image IMAGE` | Locally available Linux image (default `scranton-tools:24-r2`). |
| `--sandbox-network allow\|none` | `allow` permits tool networking (`bridge` is an alias); `none` requests blocking tool networking, not host LLM calls. Unsupported combinations fail closed. |
| `--trusted-host` | Explicitly choose or acknowledge host execution. Worktrees remain separate in Worktree mode. |
| `--no-plan` | Use one task without model planning. |
| `--lead`, `--no-lead` | [Lead mode](team-roles-gates.md#lead-mode): the Planner steers the whole run as one session (default off; not with `--no-plan`). |
| `--request-file FILE` | Request from a bounded text or strict v1 envelope file. See below. |
| `--max-cycles N` | Failed-cycle safety cap per milestone since the last human decision (default 12; 1–50). |
| `--max-stalled N` | Consecutive stalled cycles before asking a human (default 2; 1–10). |
| `--milestone-tokens N` | Token budget per milestone since the last human decision (default 500000; `0` disables; server 0–20000000). |
| `--on-breaker ask\|abort\|skip\|hive` | Terminal decision (`ask`, default; aborts without a TTY), automatic decision, or file-based decision. |
| `--timeout-min N` | Per-agent time limit (default 20 minutes). |
| `--verbose`, `--quiet` | `run`/`demo` output level. By default, each tool call, result and milestone is one event line. `--verbose` adds Hive mail lines and each agent's raw answer text. `--quiet` also hides tool lines. `scranton agent` always streams its answer. |
| `--permissions ask\|auto\|bypass`, `--approve TOOLS`, `--approval-timeout S` | [Access policy and tool approval settings](sandbox-and-approvals.md). |
| `--gates STAGES`, `--conversation`, `--no-conversation` | [Team gate workflow and conversation mode](team-roles-gates.md). |
| `--data DIR`, `--project ID`, `--chat ID` | [Registry and thread scope](projects-chats-context.md). |

### Request files

```powershell
node bin/scranton.js run --request-file request.txt --workspace "C:\Projects\MyApp" --hive .scranton-hive
```

Files must be valid UTF-8 (optional BOM removed) or UTF-16 with an LE or BE BOM. If the first non-whitespace character is `{`, the content must be exactly the strict envelope `{"v":1,"request":"..."}` with no extra keys; malformed JSON is rejected. Otherwise the content is literal text, including JSON arrays or scalars, minus exactly one trailing LF, CRLF, or CR. Requests must be nonblank and at most 32768 JS string characters. File size is at most 262144 bytes. Missing files, directories, symlinks, hardlinks, oversize files, and invalid contents result in Exit 2 with `Invalid request file` and a short reason. The CLI never deletes user request files. A positional request cannot be used together with `--request-file`.

### Standalone agent and exit codes

`agent <michael|dwight|oscar|hank|angela> "Task"` starts exactly one audited instance with the same lease and isolation as a run. With `--data DIR --project ID` it works on that project's workspace in a new chat (or `--chat ID`), like `run`; `--workspace` and `--hive` are refused there, and `--project` without `--data` is a usage error rather than a silent fallback to `./workspace` and `./hive`. No extra QA pipeline runs, and default private-worktree changes are not integrated. Explicit Shared Host mode operates directly in the workspace.

General exit codes: 0 success; 1 partial, failed, or aborted; 2 invocation error; 130 Ctrl+C. Undo has [its own result meanings](restore-points.md#exit-status).

## Durable runtime and streams

- `src/core/tools/` contains deterministic tools with path containment, centralized truncation, and JSON schemas. File-tool checks are not shell or OS isolation.
- `src/core/llm/` and `src/core/credentials/` implement provider clients, Claude/ChatGPT/Antigravity OAuth, Gemini API keys, and compatible custom providers.
- `src/core/durable/` runs SQLite workflows per chat in `<hive>/dbos.sqlite`, with markers in `<hive>/agent-step-markers`. Only `DBOS_SYSTEM_DATABASE_URL` or `DBOS_DATABASE_URL` select real DBOS on Postgres; `DATABASE_URL` is intentionally ignored. The SDK is loaded only for that backend. Keep the database and uncheckpointed markers together.
- `src/core/agent/` runs the agent loop as a workflow. It exposes durable `output`/`history` streams and `agent_state` phases `thinking`, `tool_call`, `waiting_approval`, `compaction_failed`, and `done`. Terminal workflow status is authoritative; exactly-once external effects are not guaranteed.

Agent invocations checkpoint model and tool steps; they are not CLI/RPC processes. Cancellation signals in-flight requests and tools. Cleanup is awaited before the lease is released. Uncertain external effects are not presumed to have failed or blindly retried.

Session IDs identify instances but do not load Pi session files. Canonical model history is in the workflow `history` stream; `output` holds produced output. Each new invocation is a separate workflow; reusing an explicit invocation key attaches to the same workflow. Durable steps do not automatically resume a whole orchestrator run. The Hive and database contain sensitive tasks, replies, and reasoning; do not include them in releases.

HTTP: `GET /api/runs/:runId/agents/:instanceId/stream` (SSE) and `GET|POST /api/approvals`; Registry routes are under `/api/projects/:p/chats/:c`. Reconnect with `Last-Event-ID` or inclusive `?fromOffset=N`. POST approvals with `{workflowId,step,callId,approved:boolean}` and the control headers. See [Control API](../CONTROL.md#durable-agent-streams-and-tool-approvals) and [Agent routes](../../src/server/AGENT-ROUTES.md) for exact cursor, scope, and access rules. See [tool approval CLI examples](sandbox-and-approvals.md#tool-approvals) for `watch` and `approve`.

## Direct instance chat

`agent_chat({to,text})` addresses exact instance IDs. Humans use instance chat or `POST /api/chat`. `queued` does not mean sent; `delivered` means accepted by the durable steering queue, not consumed by the model. `rejected` is definitive, while `unknown` stays uncertain and is never resent automatically. There is no standalone `message` CLI command. See the [Control API](../CONTROL.md#6-parallel-execution-direct-chat-and-durable-ownership-additive).

## Run ownership and recovery

A durable run lease prevents two writers on one Hive. After an interruption, the next CLI run automatically recovers only if the recorded process is provably absent on this host, the recorded host is this host or absent (legacy), the matching heartbeat is older than 30 seconds, and cleanup is verified. A recovered run is marked aborted and follows normal archiving when the next run starts. Otherwise the CLI reports the process state, heartbeat age, and host. Wait and retry, or confirm recovery only after checking that the former processes and containers really stopped. The same stricter rules apply to CLI recovery without confirmation; automatic server recovery uses its own rules. Neither resumes an old agent process.

```powershell
node bin/scranton.js recover --hive .scranton-hive
node bin/scranton.js recover --data .scranton-data --project PROJECT-ID --chat CHAT-ID
# Only after verifying that all earlier processes and containers have stopped:
node bin/scranton.js recover --hive .scranton-hive --confirm-stopped
```

A live owner is never released. Unknown ownership or unverified container cleanup keeps the lease without `--confirm-stopped`; confirmed recovery can still return cleanup warnings. Do not blindly delete lease files or terminate stored PIDs. See [recovery details](../CONTROL.md#6-parallel-execution-direct-chat-and-durable-ownership-additive).

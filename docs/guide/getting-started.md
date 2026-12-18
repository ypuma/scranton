# Getting started

Set up a source checkout, run your first Team task, or try a scripted demo.

[Back to the README](../../README.md)

## Source prerequisites

Use Node.js 24, npm, and Git. The CLI declares Node.js 22.19.0 as its minimum; local durable workflows need `node:sqlite`, and desktop packaging targets Node.js 24. The default Scranton OS sandbox requires the native helper on Windows (see the [helper build instructions](../../native/sandbox-helper/README.md)), `sandbox-exec` on macOS, or a separately installed, usable `bwrap` on Linux. Missing prerequisites stop the run; they do not trigger host fallback. Docker is optional and is never installed, built, or pulled automatically. See [Isolation](../ISOLATION.md).

Run these commands from the cloned Scranton repository. `node bin/scranton.js` does not require a global CLI entry. Optional `npm link` exposes the `scranton` command declared in `package.json` if the global npm bin directory is on PATH. On Windows, use `npm.cmd` and a path such as `"C:\Projects\MyApp"`. To explore before signing in, [try the scripted demo](#try-a-scripted-demo).

```sh
npm ci
node bin/scranton.js help

# Sign in with a provider (here, a ChatGPT subscription) and check status.
node bin/scranton.js login chatgpt
node bin/scranton.js accounts

# Optional: pin models for the three default Team roles: Planner (michael), Developer (dwight)
# and QA Tester (angela). Otherwise use Automatic.
node bin/scranton.js agents --hive .scranton-hive
node bin/scranton.js agent set-model michael --provider openai --model gpt-6.2-sol --hive .scranton-hive
node bin/scranton.js agent set-model dwight --provider openai --model gpt-6.2-sol --hive .scranton-hive
node bin/scranton.js agent set-model angela --provider openai --model gpt-6.2-sol --hive .scranton-hive

# Replace ~/projects/my-app with your project folder.
node bin/scranton.js doctor --workspace ~/projects/my-app --hive .scranton-hive
node bin/scranton.js run "Add a small feature with tests" --workspace ~/projects/my-app --hive .scranton-hive --sandbox scranton
```

A real run consumes model quota or incurs charges. [Automatic model selection](providers-and-models.md#automatic-selection) is the default without a configured model. If an active role needs Automatic and no supported account is signed in, Team stops and prints sign-in instructions.

## Check the setup that will run

`doctor` checks Node, Git for private worktrees, sandbox availability, configured gates, role models, prompts and writable folders. It runs offline without refreshing tokens or calling a model. An invalid workflow or unreadable active prompt is an error. A prompt missing a verdict keyword earns a warning. Exit code 0 allows warnings and 1 means a check failed.

- For the single-Hive example above, use the same `--hive` for model settings, diagnostics and the run.
- For a project session or [saved goal](cli-reference.md#goal-mode), use the same registry data folder throughout. The following commands inspect a folder before you register it. The model override is optional.

```sh
node bin/scranton.js agents --data ~/scranton-data
node bin/scranton.js agent set-model dwight --provider openai --model gpt-6.2-sol --data ~/scranton-data
node bin/scranton.js doctor --data ~/scranton-data --workspace ~/projects/my-app
```

For an existing project, use `doctor --data DIR --project ID`. A missing registered folder is reported without recreating it. With only `--data DIR`, the check covers the registry settings and data folder. In a session, `/doctor` uses that session's settings and project root or selected folder. These checks do not start a chat.

## Integration and troubleshooting

In default worktree mode, agents work in private copies. Once gates pass, Scranton writes each completed milestone back to the chosen project folder, not just at the end of the run. Existing uncommitted files form the baseline and may be edited further; Scranton does not change the user's Git history, index, or branch. Later overlapping changes cause an integration conflict. Back up the workspace first: private copies and bounded restore points are not a full backup. See [Team integration](team-roles-gates.md#parallelism-verification-and-integration).

On failure, start with the terminal diagnostics, `.scranton-hive/state.json`, `.scranton-hive/events.jsonl`, and instance outboxes under `.scranton-hive/<instance>/outbox.md`. Earlier runs are under `.scranton-hive/runs/`. See the [dashboard commands](desktop-and-updates.md#dashboards) and [recovery instructions](cli-reference.md#run-ownership-and-recovery).

## Try a scripted demo

On a registered project in the desktop app or local dashboard, select **Demo** in the run form. Team writes to a new sample folder in the chat's data. Pipeline uses its bundled sample and asks you to review the plan and the patch. Both keep your project files unchanged. You can reopen the sample in history to inspect the work.

The Team command line and a standalone dashboard with a single Hive use the workspace you give them. Choose a fresh workspace for each example. The demo writes a small project there. In the first example, QA rejects milestone `m2` once. The Developer retries it and all three milestones pass. Inspect the result with the dashboard, then run the generated tests directly.

```sh
node bin/scranton.js demo --scenario flaky --delay 0 --workspace .scratch/quick-start/work --hive .scratch/quick-start/hive
node bin/scranton.js dashboard --once --hive .scratch/quick-start/hive
node --test .scratch/quick-start/work/test/todo.test.js
```

To see a stalled milestone and its effect on dependent work, use the `breaker` scenario. The automatic skip leaves the run incomplete and returns exit code 1.

```sh
node bin/scranton.js demo --scenario breaker --delay 50 --on-breaker skip --workspace .scratch/breaker/work --hive .scratch/breaker/hive
```

The demo uses the scripted provider in the normal durable loop, with private worktrees and explicitly simulated trusted-host mode. The standard scripted adapter makes no real model or shell calls; this does not verify a sandbox boundary. Scenarios are `happy`, `flaky` (default), `breaker`, `blocked`, `changes_once`, `security_issues`, `question`, `progress`, and `access`.

For optional Docker or explicitly trusted host runs, see [Sandbox options](sandbox-and-approvals.md#execution-modes).

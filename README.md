<p align="center">
  <img src=".github/assets/logo.png" alt="Scranton logo" width="96">
</p>

<h1 align="center">Project Scranton</h1>

<p align="center">Plan, implement, and verify software changes with AI agents you can supervise.</p>

<p align="center">
  <a href="https://github.com/ypuma/scranton/releases/latest"><img src="https://img.shields.io/github/v/release/ypuma/scranton?style=flat-square&amp;color=555" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/ypuma/scranton?style=flat-square&amp;color=555" alt="MIT license"></a>
  <a href="#install"><img src="https://img.shields.io/badge/platform-Windows%2C%20macOS%20and%20Linux-555?style=flat-square" alt="Windows, macOS and Linux"></a>
</p>

<p align="center">
  <a href="https://github.com/ypuma/scranton/releases/latest">Download</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#documentation">Documentation</a> ·
  <a href="#license">License</a>
</p>

<img src=".github/assets/screenshot-team.png" alt="Scranton dashboard showing a Team run" width="100%">

## What is Scranton?

Scranton is an open-source harness for running AI coding agents against a local project. In Team mode, agents work in private Git worktrees by default, and only the verified developer snapshot is integrated. You can follow the run, send feedback, and answer approval requests from the dashboard. The harness runs on your machine; model requests go through the provider you configure.

### Team roles

| Role (id) | Responsibility |
| --- | --- |
| Planner (`michael`) | Turns the request into a validated milestone plan. |
| Developer (`dwight`) | Implements a milestone and writes tests. |
| Code Reviewer (`oscar`) | Reviews code for correctness, maintainability, and regressions. |
| Security Auditor (`hank`) | Reviews security, including trust boundaries, inputs, and secrets. |
| QA Tester (`angela`) | Verifies acceptance criteria against the exact developer snapshot. |

The Team engine defaults to the QA Tester as its verification gate. You can add the Code Reviewer, the Security Auditor, or custom reviewers and configure which gates run in parallel.

With `--lead`, the Planner stays in charge for the whole run as the main orchestrator: it plans, delegates each task, reads every report, continues or restarts agent sessions, and can revise the plan. Gates, worktree integration, and the human pauses stay enforced by the harness. [See lead mode](docs/guide/team-roles-gates.md#lead-mode).

## Highlights

| Capability | What you can do |
| --- | --- |
| [Code Mode for MCP](docs/guide/code-mode.md) | Connect personal servers in Settings → MCP. The Assistant and Team Developer can combine calls and send selected results to the model. |
| Own runtime | Run agents with Scranton's own tools, model clients, and durable workflows. No Pi runtime required. |
| Three interfaces | Use the desktop app, local browser dashboard, or terminal dashboard. |
| Two execution modes | Choose dependency-aware Team milestones or a bounded, check-driven Pipeline. |
| Sandbox options | Use the default Scranton OS sandbox, opt into Docker, or explicitly trust host execution. Host mode is not OS isolation. |
| Human decisions | Intervene when Team work stalls, approve configured tool calls, and review Pipeline plans and delivery. |
| Restore points and undo | Restore affected pre-run files from bounded backups after Team worktree integration. This is not a full backup. |
| Project memory | Enable Dreaming to consolidate recorded outcomes into advisory project memory. Optional model proposals require explicit approval. |
| Context system | Give follow-up runs bounded context from project notes and prior chats without reusing execution state. |
| Offline dictation | Dictate in the Windows desktop app after downloading a local speech model. Audio stays on your machine. |
| Desktop updates | Use signed updates on Windows, macOS, and Linux AppImage; update DEB installs manually. |
| Models and providers | Use Automatic for Team roles, pin models per agent, or add compatible custom providers. |

### Pipeline mode

Pipeline uses a separate Python/LangGraph engine. It runs bounded plan, edit, check, and review steps in a private snapshot. Independent steps can run in parallel, and revised plans require approval. Applying the final diff to your project requires a separate delivery decision. Scranton chooses an engine for each project message. Ordinary edits use Pipeline when available. Requests for parallel milestones, custom gates or agent coordination use Team. Follow-ups can switch engines in the same chat. [Read the Pipeline guide](docs/guide/pipeline.md), including when to choose Team.

<img src=".github/assets/screenshot-pipeline.png" alt="Scranton dashboard showing a Pipeline plan waiting for approval" width="100%">

## How it works

A normal Team milestone follows this path. Independent milestones can run concurrently; a dependency is satisfied only after successful integration.

```mermaid
flowchart LR
    A[Request] --> B[Plan]
    B --> C[Implement]
    C --> D[Optional review gates]
    D --> E[Verify]
    E -->|Pass| F[Integrate]
    D -->|Fail| R{Can continue?}
    E -->|Fail| R
    C -.->|Blocked| H{Human decision}
    R -->|Retry cycle| C
    R -->|Stall, budget, cap or blocker| H
    H -->|Resume work| C
    H -->|Skip or abort| S[Stop milestone or run]
```

Gate failures can return work to the Developer. A blocked gate can also pause for a human decision; retrying that gate repeats only its stage. [See the Team workflow](docs/guide/team-roles-gates.md).

## Install

Download the package for your platform from the [latest release](https://github.com/ypuma/scranton/releases/latest) and verify it against `SHA256SUMS` before opening it.

| Platform | Download | First run |
| --- | --- | --- |
| Windows x64 | `Scranton_<version>_x64-setup.exe` | Run the NSIS installer. It is not Windows code-signed, so expect a SmartScreen warning. |
| macOS 13.5 or later (Apple Silicon only) | `Scranton_<version>_aarch64.dmg` | Copy Scranton to Applications. The app is ad-hoc signed, not notarized; if Gatekeeper blocks it, see the [first-run steps](docs/guide/desktop-and-updates.md#install). |
| Linux x64 / arm64 | `Scranton_<version>_amd64.deb` / `Scranton_<version>_arm64.deb`, or `Scranton_<version>_amd64.AppImage` / `Scranton_<version>_aarch64.AppImage` | Install the DEB or make the AppImage executable. The AppImage needs FUSE or `--appimage-extract-and-run`. |

Open Scranton, register a project folder, and connect your model provider under **Accounts**. Keep Git available for private worktrees.

## Quick start

### Try the Team workflow offline

From a Scranton checkout, use **Node.js 24**, npm and Git. On Windows, use `npm.cmd` and replace Unix paths with local paths. The demo builds a tiny todo CLI in a disposable folder. It needs no account.

```sh
npm ci
node bin/scranton.js demo --scenario flaky --delay 0 --workspace .scratch/quick-start/work --hive .scratch/quick-start/hive
node bin/scranton.js dashboard --once --hive .scratch/quick-start/hive
node --test .scratch/quick-start/work/test/todo.test.js
```

Look for a failed check on milestone `m2`, a second attempt, then **3/3 milestones passed**. The demo scripts the model and shell responses. The last command runs the two generated tests with Node. See [getting started](docs/guide/getting-started.md) for setup and more scenarios.

### Work on a project

Real runs need a [model account](docs/guide/providers-and-models.md#sign-in) and consume quota or incur charges. The default Team sandbox needs the [Windows helper](native/sandbox-helper/README.md), macOS `sandbox-exec` or usable Linux `bwrap`. Back up your project first. Team writes each verified milestone back as it passes.

```sh
node bin/scranton.js login chatgpt
node bin/scranton.js accounts
node bin/scranton.js doctor --workspace ~/projects/my-app --hive ~/scranton-hive
node bin/scranton.js run "Add a small feature with tests" --workspace ~/projects/my-app --hive ~/scranton-hive
```

In a second terminal, point either dashboard at that same Hive. For the browser dashboard, first [build the UI](docs/guide/development.md) with `npm run ui:install` and `npm run ui:build`, then use `visualize` and visit `http://127.0.0.1:1725`.

```sh
node bin/scranton.js dashboard --hive ~/scranton-hive
node bin/scranton.js visualize --hive ~/scranton-hive
```

### Save an objective across attempts

[Goal mode](docs/guide/cli-reference.md#goal-mode) uses a dedicated Team chat in the project registry. Give QA an outcome it can verify on the integrated project. Use the same data folder for setup, status and any later resume.

```sh
node bin/scranton.js doctor --data ~/scranton-data --workspace ~/projects/my-app
node bin/scranton.js goal start "Preserve quoted fields in CSV exports and add regression tests" --data ~/scranton-data --workspace ~/projects/my-app --goal-tokens 250000
node bin/scranton.js goal status --data ~/scranton-data --workspace ~/projects/my-app
node bin/scranton.js goal undo-preview --data ~/scranton-data --workspace ~/projects/my-app
```

To require a particular Node test, add `--expect-test "quotes=exports quoted fields"` when you start the goal. The final QA check must link that exact passing title to its test command. On the local desktop or web dashboard, **View goal** shows the attempts, unresolved checks and recovery instructions. [Preview undo](docs/guide/restore-points.md#preview-a-goal) checks for later edits before you change any files.

For an [interactive session](docs/guide/cli-reference.md#interactive-session), run `node bin/scranton.js --data ~/scranton-data --workspace ~/projects/my-app`. Use `/doctor` to check setup, `/model` to choose role models and `/goal status` to inspect the saved goal. Team roles use Automatic by default.

## Documentation

| Guide | Covers |
| --- | --- |
| [Scranton review](docs/SCRANTON-REVIEW.md) | Strengths, distinctive features, workflow choices and improvement priorities |
| [Getting started](docs/guide/getting-started.md) | Source prerequisites, first run, demos, and troubleshooting |
| [Providers and models](docs/guide/providers-and-models.md) | Sign-in, Automatic, custom providers, and credential storage |
| [Projects, chats, and context](docs/guide/projects-chats-context.md) | Registry, follow-ups, context budgets, and repository instructions |
| [Team roles and gates](docs/guide/team-roles-gates.md) | Integration, custom roles, prompts, and human decisions |
| [Pipeline](docs/guide/pipeline.md) | Plans, check evidence, and delivery |
| [Tasks without a project](docs/guide/tasks.md) | Check, troubleshoot, or configure the computer with the Assistant |
| [Sandboxes and approvals](docs/guide/sandbox-and-approvals.md) | Execution modes, external file access, and tool approvals |
| [Dreaming](docs/guide/memory-dreaming.md) | Local project memory and optional reviewed reflection |
| [Pipeline skills](docs/guide/skills.md) | Per-project instructions learned and tested from past Pipeline runs |
| [Restore points and undo](docs/guide/restore-points.md) | Retention, conflicts, recovery, and what undo does not cover |
| [Voice dictation](docs/guide/voice.md) | Offline models, microphone setup, and privacy |
| [Desktop and updates](docs/guide/desktop-and-updates.md) | Installation, updates, dashboards, and phone relay |
| [CLI reference](docs/guide/cli-reference.md) | Run options, request files, durable streams, and recovery |
| [Configuration](docs/guide/configuration.md) | Settings, precedence, and migration limits |
| [Development](docs/guide/development.md) | Repository layout, local checks, and release verification |

| Technical reference | Covers |
| --- | --- |
| [Control API](docs/CONTROL.md) | HTTP, projects, chats, human decisions, and recovery |
| [Desktop](docs/DESKTOP.md) | Tauri, packaging, and native build targets |
| [Dreaming internals](docs/DREAMING.md) | Consolidation, provenance, replay, and reflection |
| [Skill learning internals](docs/SKILLS.md) | Trials, promotion and retirement rules, gate, rollback, and limits |
| [Dreaming research notes](docs/CLAUDE_CODE_DREAMING_RESEARCH.md) | Sources and scope of the Claude-inspired design |
| [Events](docs/EVENTS.md) | Event journal, Hive state, and dashboard contract |
| [Isolation](docs/ISOLATION.md) | Worktrees, OS enforcement, and backend limits |
| [Pipeline internals](docs/PIPELINE.md) | Engine integration, gates, API, and artifact formats |
| [Phone relay](docs/RELAY.md) | Private HTTPS setup and pairing |

## Status and limits

- **Desktop verification.** The Linux x64 AppImage passed a project run, automatic update from 0.9.0 to 0.10.0 and removal on Arch Linux. APT installed, upgraded and removed the DEB in isolated Ubuntu environments on x64 and emulated arm64. Full lifecycle checks on native macOS and Linux arm64 remain open. See [results by package](docs/DESKTOP-VERIFICATION.md).
- **Dictation** is Windows-only. Both engines support native isolation on Windows, macOS (Seatbelt) and Linux (bubblewrap). Pipeline checks run offline on macOS and Linux. Windows Low mode leaves network access open. See the [isolation limits](docs/ISOLATION.md).

## Development

Run the local checks sequentially from the repository root:

```powershell
npm.cmd run app:prepare
node --test "test/**/*.test.js"
npm.cmd run test:packaging
```

The packaging check requires freshly staged resources. It does not replace an installer lifecycle test, native sandbox verification, or a real-provider smoke test. See the [development guide](docs/guide/development.md) for the test layout and the [Desktop reference](docs/DESKTOP.md) for build requirements.

For the engine design, its boundaries and the measurements behind it, see [Engine verification](docs/ENGINE-VERIFICATION.md). The [offline checks](evidence/README.md) exercise recovery, tool dispatch, admission, source delivery and the installed macOS runtime on disposable projects.

## License

Scranton is released under the [MIT License](LICENSE).

## Third-party notices

See [Third-party notices](THIRD_PARTY_NOTICES.md) for bundled components, dependencies, and their licenses.

# Tasks without a project

Ask the Assistant to check, troubleshoot or configure your computer without registering a folder as a project.

[Back to the README](../../README.md)

## What a task chat is

A task chat belongs to no project. Use it for an instruction about the computer itself rather than about one code base, for example: inspect the Linux audio setup (`pw-cli`, `wpctl`, `aplay -l`), write a PipeWire or WirePlumber drop-in under `~/.config/...` for a USB DAC, and say how to restart and verify it.

Each message in a task chat is one run of the **Assistant** (id `pam`), alone: no planning, no milestones, no gates. A follow-up in the same chat continues it: the Assistant receives the chat's earlier requests and final reports as context (the same advisory context pack as other chats, without notes, Dreaming memory or other chats). It ends with a report of what it found, what it changed (with full paths), how to verify or undo it, and what it did not do, followed by `[TASK_COMPLETE]` or `[BLOCKED]`. A completed task exits with code 0. A blocked or missing verdict exits with code 1 and keeps the report in the chat.

Task chats are listed apart from projects and never count as one. Dreaming, Pipeline skills, project context settings and undo do not apply to them.

## Where the Assistant works

Each task chat has a private, initially empty folder under the data directory: `<data>/projects/tasks/chats/<chat>/work/`. Every run works in a fresh private copy of it, so files the Assistant leaves there are not kept between turns and nothing in it is copied anywhere. The folder is removed with the chat.

The work on the computer happens outside that folder, through commands and access requests:

- **Sandboxed by default.** A task run uses the normal Scranton sandbox (see [Sandboxes and approvals](sandbox-and-approvals.md)). Commands can read most system files. On Linux the sandbox hides the session: D-Bus, PipeWire and PulseAudio, Wayland, `XDG_RUNTIME_DIR` and `systemctl --user` are not reachable. When a task needs them, the Assistant says so and asks you to run the chat on this computer instead of guessing.
- **Run on this computer.** Host mode is opt-in per run: `--trusted-host` on the command line, or `sandbox: "host"` with `trustedHost: true` over HTTP. It is not OS isolation.
- **Access requests are unchanged.** Paths outside the private folder go through `request_access`. The home folder, filesystem roots and credential-category paths (including `~/.ssh` and anything under `~/.config`) ask a human every time, in every mode and with every permission setting; you may decline, and the Assistant continues with what it was granted. Writes outside the folder are not covered by undo.

## Command line

```text
scranton task "<instruction>" [--chat ID] [--data DIR] [--model PROVIDER/MODEL] [--thinking LEVEL] [--trusted-host] [--permissions MODE]
scranton task --list [--data DIR] [--json]
```

Without `--chat`, `task` creates a task chat and prints how to continue it. Approvals and access requests are answered in the terminal, as in `scranton run`. `--model` and `--thinking` choose the Assistant's model for this run; otherwise its saved setting (`scranton agent set-model pam ...`, the Agents panel) or Automatic applies. The data directory defaults to the desktop app's. Recovery of an interrupted task run takes the chat alone: `scranton recover --data DIR --chat ID`.

In the interactive session (`scranton` with no arguments), a folder that cannot be a project, such as your home folder, a filesystem root or a folder that holds registered projects, opens task chats instead of failing. `/chats` and `/resume` work on task chats there; `/pipeline`, `/team`, `/undo`, `/skills`, `/context` and `/dreaming` need a project folder.

## Desktop and HTTP

Task chats use the existing chat routes with the reserved scope id `tasks`: `POST /api/projects/tasks/chats` creates one, `POST /api/projects/tasks/chats/<chat>/runs` starts a run. `GET /api/projects` returns them in a separate `tasks` object next to `projects`. Project-level routes refuse the scope. See [Control API §8](../CONTROL.md#8-projekte-chat-threads-und-run-historie).

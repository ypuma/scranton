# Pipeline skills

Let the Pipeline learn short, tested instructions from its own past runs in one project.

[Back to the README](../../README.md)

## What it does

A skill is a short instruction (at most 600 characters) for one Pipeline situation, such as the first plan or a repair after a failed check, aimed at one recorded problem signal, such as citing a file the model never saw. Skills live in a per-project library at `<data>/projects/<project-id>/skills`. When learning is on, every new real Pipeline run in that project pins the current skills at start and shows the relevant ones to the models as advisory guidance.

New skills do not count as working just because they were written. A new skill starts as `trial`: some runs see it, others do not. When a run ends `succeeded` or `failed`, the engine records which runs saw which skills and whether the targeted problem came back. It promotes a trial skill to `active` only when the measured comparison favours it, and retires it when the comparison goes against it. Active skills keep a small hold-out group, so a skill that stops helping is retired again. This bookkeeping needs no model call.

Skills never skip checks, reviews, approvals or sandbox rules, never change a running run, and are not proof of better quality: they are ranked by the problem signals the engine can measure. Demo runs, runs that a human rejected or cancelled, and Team chats do not take part.

## Recording, on and off

Each Registry project is in one of three states:

| State | How | Effect |
| --- | --- | --- |
| recording (default) | no `library.json` in the library folder | Every real Pipeline run that ends `succeeded` or `failed` adds one outcome record; nothing is proposed or shown, no model is called and no prompt changes |
| on | `skills on` | Outcomes are recorded and skills are learned, tested and shown as the mode below says |
| off | `skills off` | Nothing is recorded or shown; existing records and skills are kept |

Recording is on for every project from the start, so that switching learning on later can use the runs you have already made. An outcome record holds which situations each model call was in, which problem signals followed, the run's status and a few short failure or context excerpts (a file name, a failing test name, an error line); it holds no prompts, task text or code. Demo runs and runs a human rejected or cancelled are not recorded. To stop recording for a project, run `skills off`; it creates the library file with mode `off`.

```sh
node bin/scranton.js skills status --project PROJECT-ID   # recording run outcomes, N recorded runs
node bin/scranton.js skills on     --project PROJECT-ID   # turn learning on
node bin/scranton.js skills off    --project PROJECT-ID   # stop recording and learning
```

`--data DIR` (or `SCRANTON_DATA`) selects the data folder; without it the desktop app's data folder is used, as for `scranton pipeline`. `scranton projects list` shows project IDs.

Modes, set with `skills on --mode MODE`:

| Mode | Effect |
| --- | --- |
| `auto` (default) | Records outcomes, proposes skills for measured gaps and starts them as trials |
| `propose` | Like `auto`, but new skills wait as `proposed` until you approve them |
| `observe` | Records outcomes only; skills are measured but not shown |
| `off` (`skills off`) | The engine ignores the library: nothing is recorded or shown, nothing is deleted |

## Cost of the learner

Recording alone never starts the learner. After a real run in a project with learning on ends `succeeded` or `failed`, Scranton starts one background learning cycle with the run's own planner model. It makes a model call only when the recorded runs show a gap (the same problem in several runs of one situation), and it proposes at most one skill per cycle; each proposal is checked against a small scripted test set before it is admitted. That call uses tokens, money or subscription quota of the planner's account. Learning runs after the run has finished, never delays it or changes its result, and a failed cycle only shows up in the skill status. `skills off` stops it. `scranton pipeline "<task>"` waits for this cycle before it exits (up to 5 minutes) and prints one line with its result, such as admitted skills or `no new proposal: no gap`; the run's exit code stays the same, and Ctrl-C stops the learner.

## Commands

```sh
node bin/scranton.js skills status   --project ID [--json]
node bin/scranton.js skills on       --project ID [--mode auto|propose|observe]
node bin/scranton.js skills off      --project ID
node bin/scranton.js skills learn    --project ID          # recompute promotions, no model call
node bin/scranton.js skills journal  --project ID [--limit N]
node bin/scranton.js skills rollback --project ID [--to REVISION]
node bin/scranton.js skills approve|reject|disable|lock|unlock --project ID --id SKILL
```

`status` lists the mode, revision, counts, each non-retired skill with its situation, target signal and evidence (`clean x/n vs y/m` compares runs without the problem among runs that saw the skill and runs that did not, `P` is the estimated probability that the skill helps), then open gaps. `rollback` restores the skills of an earlier revision and never changes the mode. `approve` starts a proposed skill as a trial and `reject` retires it; `disable` retires any skill; a locked skill is never changed automatically. Every change gets a new revision in the journal; `rollback` restores the previous revision, or the one named with `--to`. While a project is only recording, `status` shows the number of recorded runs and the open gaps, and `learn` recomputes the gaps; neither switches learning on. All other commands except `on` and `off` need learning to have been switched on once. The same actions are available to local tools over the Registry server's HTTP API (`/api/projects/ID/skills`, see [Control API](../CONTROL.md#project-skills-registry-only)), and in the app, see below.

## In the browser

In the desktop app or a Registry server, open the project's **…** menu in the sidebar and
choose **Skills**. The overview shows the saved mode, recorded runs and last learning cycle.
Review proposals first. **Approve** starts a trial and **Reject** retires the suggestion.
Use **Learning** to compare modes and see when the planner account can be charged. An
unapplied choice survives refreshes while the drawer stays open.

Under **In use** you can lock, unlock or disable skills and compare clean runs with and without
each instruction. Expand the gaps and retired skills for more context. **History** loads the
last 20 journal entries on demand. **Roll back** restores skills from an earlier revision while
keeping the current mode and recorded runs. Turning off, disabling and rolling back ask first.

The drawer refreshes after each action and after a Pipeline run ends. You can also choose
**Refresh**. If the library changed while you were deciding, review the new state and decide
again. A failed refresh leaves old details read-only until a fresh read succeeds. A
single-project server has no Skills drawer.

The library holds skill text, revisions, a journal and per-run outcome records without prompts, task text or code. The outcome records keep a few short failure excerpts per run (a file name, a failing test name, an error line) for the learner, and skill text can describe your project; do not publish the folder.

## What to expect

How much skills help depends on how much the model gets wrong. Two experiments on one test project show the range:

- **A strong model (`gpt-6.2-sol`, 90 runs)** succeeded almost every time without help. One skill was promoted; it reduced how often the implementer had to ask for missing files, and model calls and cost per run stayed about the same.
- **A cheaper model (`gpt-6-luna`, 490 runs)** failed in about four of ten runs. Left alone for 250 runs, learning proposed 20 skills, promoted 6, and retired 7 that did not help or did harm. With the resulting skills switched on, the same model needed 9% fewer model calls and 10% less money per run than with skills off, and 64% of runs succeeded against 54%. The saving is statistically solid; the difference in success is likely but not certain, and it came from the small tasks: on larger multi-feature tasks the skills made no measurable difference.

Expect slow decisions. Each one needs at least ten comparable runs, and most proposed skills are closed as unproven.

See [Skill learning internals](../SKILLS.md) for the decision rules, the regression gate, the measured error rates of the promotion rule, the real-model experiment and the limits.

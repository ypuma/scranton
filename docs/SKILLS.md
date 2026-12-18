# Pipeline skill learning — internals

How the Pipeline engine learns from its own runs: what a skill is, how one is created, tested,
promoted, retired and rolled back, and where the boundaries are.
[User guide](guide/skills.md) · [Pipeline](PIPELINE.md) · [Engine architecture](../engine/docs/ARCHITECTURE.md)

Status: implemented in `engine/src/scranton_pipeline/skills/` and verified with scripted models
only. No real model has run with learned skills yet, so a benefit for real models is unmeasured;
what is verified is that the loop measures, decides and reverts correctly.

## The idea

A reflection loop that rewrites its own instructions has no way to know whether the rewrite helped.
This system treats every learned instruction as a hypothesis and tests it the way a product change
is tested: some runs get it, comparable runs do not, and recorded run outcomes decide.

1. **Experience.** Every finished run is reduced to a small record of what happened in each model
   call: which situation it was in and which failure signals or avoidable context rounds followed.
2. **Gaps.** A failure signal that keeps recurring in one situation is a capability gap.
3. **Proposal.** A learner model writes one short skill for the gap. It cannot choose what the skill
   is judged on and cannot write the library.
4. **Gate.** The candidate must pass text rules and a regression run of the eval pack.
5. **Trial.** The skill is shown in a random half of the following runs.
6. **Decision.** When the runs that saw it have the failure signal credibly less often, it becomes
   active; when not, it is retired. Active skills keep a small hold-out so that one that stops
   helping is retired again.
7. **Reversal.** Every change is a journaled library revision; any revision can be restored.

Steps 1, 2, 5, 6 and 7 need no model. Step 3 is the only model call, at most one per cycle and only
when a gap exists.

## What a skill is

```json
{"id": "read-before-planning-3f9a1c", "title": "Read before planning",
 "body": "Request a read of every file the plan will modify before returning the plan.",
 "situation": "plan.start", "signal": "violation:unseen_target",
 "status": "trial", "goal": "improve", "supersedes": [], "locked": false}
```

- `situation` is one of the engine's fixed situations (`plan.start`, `plan.repair`,
  `implement.start`, `implement.checks_failed`, `review.start`, …; the vocabulary of
  [procedural guidance](../engine/docs/ARCHITECTURE.md)). The skill is shown only to the role in
  that situation.
- `measured_in` (optional, also a vocabulary member) is where the skill is measured; absent, it is
  measured where it is shown. The fix for a problem is often another role's: an implementer that has
  to ask for files needs a plan whose steps list them in `context_files`. Such a skill is shown at
  `plan.context` and measured at `implement.start`. Its **target** is `(measured_in or situation,
  signal)`. Libraries written before this field load, pin and assess unchanged, and the field is only
  written when set.
- `signal` is the failure signature it must reduce: `violation:<kind>` (a grounding violation),
  `next:<situation>` (the next call of the same role landed in a failure situation, for example
  `next:implement.checks_failed`, or in an avoidable context round, see below), or `fail:<code>`
  (the run failed there).
- Python sets `id`, the target (`measured_in` and `signal`) and `goal`. The learner supplies `title`
  (≤ 80 characters), `body` (≤ 600), a rationale, which active skills it replaces and, optionally,
  the situation the skill is shown in.

A skill is advisory prompt text. It grants no tools, rights, routing, budgets or approvals, is never
grounding evidence (evidence-shaped tokens are rejected at admission and neutralised at rendering),
and cannot change checks, limits, schemas, gates or the scorer. The executing LangGraph is not
modified by learning.

## Library

One directory per project (`<data>/projects/<id>/skills` when started through Scranton, any
directory through the engine CLI):

| File | Content |
|---|---|
| `library.json` | Current skills (including the newest 200 retired ones, which are the rejection memory), `revision`, `settings.mode` |
| `revisions/<n>.json` | The library at revision `n`; the newest 50 are kept |
| `journal.jsonl` | One row per change: admit, promote, retire, approve, lock, configure, rollback, rejected proposals, skipped cycles |
| `experience.jsonl` | One record per ingested run; the newest 500 are kept |
| `rejected.jsonl` | Rejected proposals with reason and diagnostics |
| `.history-pending.json` | Transient recovery record with byte offsets and redacted appends. Keep it with the library if present. |
| `usage.jsonl`, `events.jsonl` | Learner model usage and calls |
| `gate/` | Scratch of a failed regression gate (newest 3), removed when the gate passes |

Every read-modify-write holds the library lock. `library.json` is only replaced atomically. Modes:
`auto` (propose and trial automatically), `propose` (new skills wait as `proposed` until a human
approves them), `observe` (record and report, show nothing), `off` (the engine ignores the library).

### Interrupted history writes

A revision is committed when the engine atomically replaces `library.json`. Before that it
saves the revision snapshot and prepares the journal rows in one recovery record. A proposal
rejection leaves the library unchanged, so publishing its recovery record commits the pair
of cooldown and history entries. The record contains the exact redacted bytes to append at
each original offset. This preserves even two identical, legitimate rows. After flushing the
appends the writer removes the record. Snapshot pruning can wait until the next revision.

A reader sees the prior revision or the complete committed changes, even while the log
contains a partial line. It includes missing committed bytes in memory and never repairs files
during a read. Bounded history requests read from the end of a fixed prefix, skipping damaged
legacy lines as before. The next writer settles any pending record under the library lock.
It discards an uncommitted revision or appends just the missing bytes. If other edits at the
offset conflict, it preserves those bytes and refuses the update. A saved decision can return
a warning about a pending sync. Check disk space and file access before making another edit.

These guarantees cover abrupt process exits with the current writer on local filesystems.
Raw JSONL readers and older engines may briefly see incomplete history. Avoid simultaneous
writers from different releases. Power loss, filesystem damage and manual rewrites can require
separate recovery. The recovery record is bounded to one decision. No migration is required.

To replay the failure tests, use the Pipeline virtualenv in the repository root.
`python evidence/verify-skill-history.py` stops a fresh child process at each byte of a first
configuration, a three-entry revision and a rejection, then interrupts recovery as well.
It checks the read-only view, the exact settled files and a second settlement against an
uninterrupted run. `python evidence/bench-skill-history.py` measures full and latest-20 reads
at 1,000 and 100,000 rows, idle and with an independent writer. Each tool accepts
`--source DIR` to compare with a different tree containing `scranton_pipeline`.

## In a run

Enabled by the operator config:

```json
{"skills": {"enabled": true, "library": "/path/to/library", "max_bytes": 1500,
            "trial_fraction": 0.5, "holdout_fraction": 0.1}}
```

The key is serialised only when enabled, so existing configurations keep their digest and, with
skills off, prompts are byte-identical to before.

At run start the engine assigns each skill an **arm** from a hash of the run id and the skill id
(no randomness at run time, the same run always gets the same arms):

| Skill status | Arm | Shown |
|---|---|---|
| `trial` | `treatment` with probability `trial_fraction`, else `control` | treatment only |
| `active` | `suppressed` when a treatment-arm trial skill supersedes it; else `holdout` with probability `holdout_fraction`; else `shown` | shown only |

The arms and the texts of the shown skills are copied to `artifacts/skills.json` and pinned by
digest in `run.json`; a resume uses only that copy and fails with `skills_changed` if it was edited.
A later library change never affects a running run.

Skills for the current situation are rendered into their own prompt block,

```text
Learned skills (advisory - the rules and the schema always win)
- [<id>] <title>: <body>
```

active skills first, then by evidence, whole skills only, within `max_bytes`. The block has its own
allowance on top of the prompt budget and does not displace evidence, history, repository
instructions or procedural guidance.

Additive status and events (schema stays 1): `status.skills {enabled, revision, mode, shown, trial}`
(present when skills are on), event `skills {role, scope, situation, shown:[id]}` for every model
call, `feedback {kind, summary}` when a node hands failure feedback to a model, and
`skills_updated {ingested, promoted, retired, revision}` after the run. The existing `context`
event carries an additive `asked` list: up to 8 fulfilled requests `{kind, path, query?}` (path ≤ 160
characters, search text ≤ 80, redacted), with `lane` inside lanes like every lane event; `requests`
and `fulfilled` keep their meaning. The pinned copy carries `measured_in` only for skills that have
it, so the digest of a run without such skills is unchanged.

## Experience

When a run ends `succeeded` or `failed`, the engine extracts one record from the run directory
(`events.jsonl`, `grounding.jsonl`, `usage.jsonl`, `status.json`), without a model or a clock:

```json
{"run_id": "…", "status": "succeeded", "failure": null, "arms": {"read-before-planning-3f9a1c": "control"},
 "llm_calls": 6, "tokens": 1200, "adjusted": 0.53, "violation_rate": 0.17,
 "calls": [{"role": "planner", "situation": "plan.start", "signals": ["next:plan.repair", "violation:unseen_target"], "shown": []}, …],
 "details": [{"situation": "plan.start", "signal": "violation:unseen_target", "detail": "calculator.py"}],
 "routes": {"plan>plan:output_invalid": 1, …}, "nodes": {"plan": {"n": 2, "s": 0.01}, …}}
```

Signals are set without a model. `next:<failure situation>` marks the previous call of the same
role and lane when the next one is a repair, a rejected edit, failed checks or review changes. Two
signals mark **avoidable context rounds**: a call followed (same role, same lane) by a call in
`implement.context` gets `next:implement.context`; a call in `plan.context` followed by another
`plan.context` call gets `next:plan.context`. The first `plan.start` → `plan.context` round is
structural (the planner has seen no file yet) and is not a signal.

`details` are at most eight short, redacted excerpts per run (violation details, failure feedback,
and for a context-round signal what that round asked for, for example
`read src/store.js; search "reserve("`, from the newest `context` event of that lane between the two
calls); the kinds share the cap in turn, so none crowds out another. They are what the learner reads.
Runs recorded before `asked` existed still yield the signals, without such a detail. The record holds no prompts, task text or code. Runs a
human rejected or cancelled, demo runs and gate rollouts are not recorded.

## Decisions

For a skill, a run is an **opportunity** when both the situation it is shown in and its target
situation occurred, and **clean** when no call in the target situation carried the skill's signal. The comparison is between arms of the same
period, so a change of model or project affects both arms alike.

`P` is the probability that the treatment arm's clean rate is higher than the control arm's, from
independent Beta(1 + clean, 1 + n − clean) posteriors (closed form, no sampling, no dependency).

| Skill | Rule (defaults) | Result |
|---|---|---|
| trial | both arms ≥ 5 opportunities and P(run success lower with the skill) ≥ 0.97 | retired `harmful` |
| trial | both arms ≥ 5 and P ≥ 0.95 (for a context-round signal also: fewer context rounds per run, over all roles, with the skill than without) | promoted to `active`; skills it supersedes are retired |
| trial | both arms ≥ 5 and P ≤ 0.05 | retired `worse` |
| trial | 40 opportunities without a decision | retired `no_measurable_effect` (a consolidation is promoted when P ≥ 0.4; a context-round skill with P ≥ 0.95 but no fewer context rounds is retired `no_saving`) |
| trial | 400 recorded runs since it started without a decision | retired `too_rare` (a consolidation with both arms ≥ 5 is promoted when P ≥ 0.4) |
| active | newest 60 opportunities, both arms ≥ 5, P(run success lower when shown than in the hold-out) ≥ 0.97 | retired `harmful` |
| active | newest 60 opportunities, both arms ≥ 5, P(shown cleaner than hold-out) ≤ 0.1 | retired `decayed` |

A trial is only evaluated at every fifth opportunity. Looking after every run and stopping at the
first favourable moment would promote noise: simulated with a skill that has **no effect**, the
every-run rule at P ≥ 0.9 promoted it in about a quarter of trials. With the rule above
(seeded simulation, kept as a test):

| True effect (clean rate with / without) | Promoted | Notes |
|---|---|---|
| none (0.5 / 0.5) | about 13% (10% at 0.8 / 0.8) | most of these are later retired by the hold-out check |
| strong (0.95 / 0.4) | about 99% | after about 17 opportunities on average |
| moderate (0.8 / 0.5) | about 70% | the rest are closed as unproven and can be proposed again in other words |
| makes the target worse (0.3 / 0.6) | under 1% | |
| breaks runs (run success 0.5 / 0.9) | about 5% | about 79% retired as `harmful` |

Low run volume is the binding constraint: a decision needs at least ten opportunities, and a skill
with a small real effect will often be closed as unproven. That is the intended bias — an unproven
skill costs prompt space in every later run.

The context-round signals (`next:implement.context`, `next:plan.context`) stand for a wasted model
call, so a skill measured on one of them must also show fewer context rounds per run in its
treatment arm than in its control arm, counted over all roles and over the same runs P is computed
on. Otherwise the trial continues: a skill can remove the implementer's question by making the
planner ask more, and that moves the cost without saving it. Total model calls would be the more
direct measure, but they vary too much for other reasons: in simulation, comparing total calls
promoted such a cost-moving skill in 27% of trials and rejected 4.5% of real savers, comparing
context rounds 4.5% and none. Evidence reports mean context rounds, model calls and tokens per run
for both arms (`rounds_*`, `calls_*`, `tokens_*`); only the rounds are decided on.

Runs recorded while the library was in `observe` mode never count as opportunities: nothing was
shown in them, so they say nothing about a skill, and counting them would mix another period into
the comparison. The record stores the mode the run was pinned with.

Only 500 records are kept. The 400-run limit above closes a trial before its earliest runs are
pruned, so the runs a look was made on are never replaced by other runs.

A human-locked skill is never retired or superseded automatically.

## Gaps

Over the newest 50 records, a `(situation, signal)` pair is a gap when the signal occurred in at
least 3 runs and in at least 20% of the runs with that situation. Not raised: a target that already
has a proposed or trial skill; a situation that a trial or proposed skill is shown in or measured in; a target in
**cooldown** (fewer than 10 new opportunities since its last rejected proposal or retired skill).
Library caps, checked at load and again at admission: at most one trial skill per shown situation,
at most one per target and at most three in total (proposals waiting for approval count as the
trials they would become), so trials do not confound each other. A proposed
skill waiting for approval holds its situation and target in the same way, so a second proposal
there is refused instead of becoming one that could never be approved.

For a gap at situation X, only runs in which every active skill shown in X or measured in X was
shown count: evidence from before a skill existed does not produce a new gap. A gap whose target
already has an unlocked active skill (wherever that skill is shown) is a `revise` gap (the new skill
is trialled against the old one, which is suppressed in the treatment arm). A situation whose active skills no longer fit the byte budget, or number more than three,
raises a `consolidate` gap: the learner merges them, and the merged skill is promoted on
non-inferiority because it frees prompt space.

## Learning cycle

`skills learn` runs: ingest given run directories (idempotent) → apply decisions → compute gaps →
for the top gap, ask the learner → admit or reject. On a library whose mode is `off` it does none of
this and reports `skipped: "mode off"`.

The learner prompt is one redacted JSON document (≤ 30000 bytes): the gap with counts, the contrast
between clean and failing runs (counts and mean model calls), failure details (including what was
asked for in context rounds), the current skills shown or measured in the gap's situation with
evidence, up to five retired or rejected skills for the same target with their reasons, the list of
situations with their one-line descriptions and roles, and the output rules. The rules let the
learner choose where the skill is shown: "show it to the role that can prevent the signal; the skill
is judged on the gap's situation and signal regardless". Python still sets `measured_in` to the
gap's situation and `signal` to the gap's signal; a proposal without a situation is shown in the
gap's situation. A `revise` may show the new skill elsewhere than the skill it replaces, but it may
supersede only active skills with the gap's own target, because only that target is measured; a `merge`
stays in the gap's situation, because consolidation is about one situation's prompt bytes. The traces
are marked as untrusted data.

The prompt also carries a fixed `harness` text describing how the roles hand off (what the planner
sees and returns, which files Python pre-reads for the implementer at `implement.start`, when checks
run and what the reviewer sees); it is never dropped by the byte cap. An implementer context-round
detail ends with facts derived from the same run, for example `[step 1 of 4; planner had read 3 of 4]`:
the step's position in its plan and how many of the asked read paths the planner had already read.

Admission is Python's decision. A proposal is rejected — journaled, with a cooldown — for: action
`none` or not matching the gap, a situation that is not a vocabulary member (or, for a merge, not the
gap's), text rule violations, wrong `supersedes`, a body that repeats an
existing, retired or previously rejected skill for the target, not fitting the byte budget (measured
as prompts encode the skills block, so a skill that is admitted is also shown), library
caps, or a failed gate. A provider error, a deadline or a broken gate is a skipped cycle, not a
rejection.

A situation in which a trial or proposed skill is already shown is marked `taken` in the prompt's situation
list, because a second trial there would be refused by the caps. Rejections for `library_caps` or
`stale` say nothing about the skill: they start the gap's cooldown, but the same text may be
proposed again later and they are left out of the learner's memory.

The **regression gate** runs the eval pack's `val` split twice with skills forced on — the current
library and the candidate library — and passes only when every task that met its expectation still
does and the mean score does not drop. With the built-in `core` pack and scripted models this takes
about 20 seconds; it catches a skill that breaks the mechanics, not one that merely fails to help.
`--gate-models config --real-calls` runs the same gate with real models. Evaluation runs never
write to a library.

## Human control

```sh
python -m scranton_pipeline skills status    --library DIR
python -m scranton_pipeline skills learn     --library DIR [--run-dir DIR]... [--config FILE --learner planner|implementer|reviewer|refiner --real-calls]
                                             [--learner-script FILE] [--gate core|none|PATH] [--gate-models scripted|config] [--max-seconds N]
python -m scranton_pipeline skills journal   --library DIR [--limit N]
python -m scranton_pipeline skills rollback  --library DIR [--to N]
python -m scranton_pipeline skills approve|reject|disable|lock|unlock --library DIR --id ID
python -m scranton_pipeline skills configure --library DIR --mode off|observe|propose|auto
```

The Python commands `configure`, `rollback` and every edit by skill ID also accept
`--expected-revision N`. The library lock protects both the comparison and the mutation, even
when the edit would be a no-op. A mismatch returns exit 2 with code `stale_revision`.
This protects the reviewed instructions, decisions and settings. Evidence can refresh within
a revision. Without the option, commands work against the current library as before.

`scranton skills …` wraps these per project ([guide](guide/skills.md)). `rollback` restores an
earlier revision as a new revision, so a rollback can itself be rolled back; a skill whose status the
rollback changed starts its evidence afresh, so the engine does not immediately repeat the decision
that was reverted. A rollback restores skills only: the mode stays as it is and changes only through
`configure`, so undoing a change can never switch learning on. `disable` retires a skill for good: the
same text is not admitted again.

With `--parent-guard`, `skills learn` stops when its parent process goes away (exit code 5,
`skipped: "stopped"`, nothing admitted). A cycle also makes no learner call once the library has been
switched off or to `observe` in the meantime, and a run that finishes after the library was switched
off records nothing.

## Scranton integration

The Node supervisor attaches `<data>/projects/<id>/skills` to every real Pipeline run of a project,
never to demos, whether or not `library.json` exists. A project is in one of three states:

- **recording** (the default; no `library.json`): the engine reads an empty library, shows nothing,
  and appends one outcome record per `succeeded` or `failed` run to `experience.jsonl`. No model is
  called and no prompt changes.
- **on** (`library.json` with mode `auto`, `propose` or `observe`; `scranton skills on` creates it).
- **off** (`library.json` with mode `off`; `scranton skills off` creates it when it is missing): the
  engine ignores the library, so nothing is recorded or shown, and the run reports
  `status.skills.enabled: false`. Node still supplies the library path.

The local engine records eligible results without contacting a model. Before
publishing a terminal status it saves a private receipt in `checkpoints.sqlite`
with the intended outcome, library revision and assessment ID. Completion
checks the current mode under the library's rules. A run that finished with
skills off stays skipped. A pending receipt can recover an interrupted append,
promotion or retirement, using the original sequence and assessment ID. A run
outside the 500-record deduplication window cannot be reinserted through this
automatic recovery path.

The optional background learner requires an enabled run and a current library
in `auto` or `propose`. The supervisor checks this before fetching the planner's
credentials and again before launch. The queue holds no credentials. It looks
up the planner against the saved provider route when the job starts. Switching
to `observe` or `off` prevents new learner calls. This work is serialized per
project. A follow-up batch retains the saved configuration path for each trigger.
When a chat disappears before the batch starts, the learner drops its runs and uses
the newest remaining planner configuration. An empty batch skips the model call.
Cancelling the learner also stops it while waiting for credentials. A missing account
or model can skip learning without undoing a delivery.
The supervisor exposes the result in `supervisor.skills(projectId).lastLearn`.
Records gathered while recording count as soon as learning is switched on. The one-shot `scranton pipeline "<task>"` waits for that
cycle before it exits and prints its result to stderr; the run's exit code does not change, and
Ctrl-C, SIGTERM or SIGHUP stops the learner. The learner runs under the same parent guard as a run, so it
does not outlive the server or the CLI. Removing a project drains accepted writes and cancels
the learner before deleting history. An unconditional HTTP `off` cancels a running cycle before
and after configuring the library. With a revision check it cancels only after a successful
commit, so a stale request cannot stop the current cycle. Under the library lock a learner
checks the current mode again before admitting, rejecting or reassessing skills. After a
switch to `observe` or `off` a late proposal is skipped. A switch to `propose` requires human
approval even when the learner started in `auto`. The Registry server has project routes
`GET|POST /api/projects/:p/skills` and `GET /api/projects/:p/skills/journal`
([CONTROL.md](CONTROL.md#project-skills-registry-only)). The browser UI's Skills drawer (a project's "..." row in the
sidebar, Registry only) reads and posts through these routes and shows the state, skills, gaps and journal as plain text.

## What is recorded for later graph-level learning

Each experience record also stores `routes` (how often each routing edge was taken, with its reason)
and `nodes` (visits and seconds per graph node), next to the arms and outcomes. Nothing reads them
yet. They are the evidence a later step needs to treat a routing parameter, a limit or a guidance
edge as the same kind of hypothesis as a skill: a pinned variant per run, a random arm, the same
outcome comparison, the same journal and rollback. The mechanism in `runtime.py`, `assess.py` and
`store.py` does not depend on the variant being prompt text.

## What has been verified

The tests below use scripted models, on Linux with the host sandbox, and make no provider call. The
two real-model experiments are reported separately further down
([strong model](#a-real-model-trial), [cheaper model](#a-second-experiment-with-a-cheaper-model)).

- `engine/tests/skills/` (unit, flow and lifecycle tests) and the complete engine suite pass.
  The lifecycle test drives 32 real pipeline runs: a gap is raised only after three failing runs; the
  learner's skill passes the real `core` gate and enters trial; it is promoted with 5 of 5 clean
  treatment runs against 0 of 5 control runs; a skill that makes runs fail is retired as `harmful` and
  never becomes active; one without effect is closed as `no_measurable_effect`; a rollback is not
  re-applied from old evidence; `propose` mode holds a skill until `approve`. Revision and
  consolidation are covered end to end as well (`test_lifecycle_revise.py`, 40 real scripted runs): a
  revise trial suppresses and then retires the old skill, a merge is promoted on non-inferiority with
  a human-locked skill left untouched, and a worse merge is retired while its members stay active.
- `test_lifecycle_context.py` drives 16 real pipeline runs with a scripted implementer that asks for
  the test file unless its step lists it in `context_files`, and a planner that lists it only with the
  learned skill in its prompt. The three baseline runs raise `implement.start` /
  `next:implement.context` with the detail `read test_calculator.py`; the learner shows its skill at
  `plan.context` and Python measures it at `implement.start`; the trial is promoted under the default
  policy after 10 runs (5 of 5 clean with the skill, 0 of 5 without, P = 0.999); treatment runs use 4
  model calls and control runs 5, and the runs after promotion use 4 instead of 5.
- The promotion rule's error rates above are asserted by a seeded simulation test.
- A seeded long-run simulation (`test_longrun.py`, 2,000 simulated runs through the real library
  code, about 75 seconds) gives every proposed skill a hidden true effect — strongly or weakly
  helpful, useless, worse, harmful to run success, helpful and later decaying, or moving a context
  round to another role — and lets the loop run alone, with a scripted human switching modes,
  approving, locking, disabling and rolling back along the way. Invariants are checked after every
  run (caps, record and revision limits, no trial older than 400 runs, nothing shown or decided in
  observe or off stretches) and held in all 12 seeds tried. In the pinned seed every transition
  occurs, including those not seen with a real model: 3 active skills retired `decayed`, 2 merges
  promoted and 2 retired, 2 `no_saving`, 1 `too_rare`. Signal hits per run fall from 3.06 in the
  first 500 runs to 0.96 in the last 500 (4.00 in the same world with learning off), run success
  rises from 0.75 to 0.89 (0.86), and model calls fall from 7.5 to 6.2 (7.9). No skill that breaks
  runs is active at the end. The simulation found two defects, since fixed: an active
  skill that lowers run success was never retired, and proposals waiting for approval did not count
  toward the trial cap. Only the pinned seed shows every rare transition; one seed in twelve still
  promotes a cost-moving skill. These are properties of the decision code in a made-up world, not
  measurements of a model.
- Packaging: staged with Node 24 and a Rust toolchain (`npm run app:prepare`, including the bundled
  Pipeline runtime and its offline smoke test); the packaging tests pass against the staged app
  (114 passed, 1 Windows-only test skipped); the desktop shell built from that staging opens on
  Linux. The complete lifecycle through the public commands also passes when the engine is loaded
  from a copy made with the staging filter.
- Two independent reviews of the first committed version (engine; Node and browser) found eleven
  defects, nine of them reproduced with scripts before they were fixed. The larger ones: runs from
  an `observe` period could retire a trial that was never shown; a revision could retire an
  unrelated proven skill; a skill with many non-ASCII characters could be admitted and then never
  fit a prompt; a trial in a rare situation never ended; the background learner could outlive
  Scranton; and removing a project did not stop its learner, which then recreated the deleted
  library. Each has a test that fails without its fix.
- An independent run through the public commands only (`scranton skills on`, engine `run`/`resume`,
  `skills learn` with the default gate, `scranton skills status|journal|rollback`), with a scripted
  planner that plans blind unless the learned skill is in its prompt: 3 of 3 runs before the skill
  had the violation and used 5 model calls; the gate took 17 seconds; the trial was decided after 15
  runs (8 of 8 clean with the skill, 0 of 7 without); the 6 runs after promotion had no violation
  and used 4 model calls each.
- Node: attaching the library (also while recording), the background learner trigger, the one-shot CLI's wait for it, the
  HTTP routes and the CLI are tested against the fake engine; `scranton skills …` was also exercised against the real engine.

The scripted planner is built to respond to the skill, so these numbers show that the loop detects,
measures, decides and reverts correctly — not how much a real model gains.

### What recorded real-model runs show

Experience records were extracted, without new model calls, from 18 Pipeline runs recorded during
earlier benchmarks (`gpt-6.2-sol` and `gpt-6-luna`). Real models almost never produced the failure
signals the learner first looked for: one `next:implement.checks_failed` in 14 runs and no grounding
violation at all. What they waste is context rounds: in 9 of 14 `gpt-6.2-sol` runs the implementer
needed at least one extra call to ask for files (up to seven extra calls in one run), and in 4 of 14
the planner needed a second context round. The fix for an implementer's round usually belongs to the
planner, whose step `context_files` did not list what the implementer needed. That is why context
rounds are signals and why a skill can be shown in one situation and measured in another.

### A real-model trial

One experiment with real model calls, run once on 2026-11-29: 90 Pipeline runs with `gpt-6.2-sol`
(thinking `medium`) for planner, implementer, reviewer and learner, engine-direct with patch
delivery, three runs in parallel, one shared library in `auto` mode, 23.30 USD in total. The tasks
were fixtures written for this experiment: a small JavaScript project and four multi-feature tasks
on it. The harness and its logs live in the git-ignored `.scratch/pipeline/skills/real/`.

| Stage | Runs | Succeeded | Model calls per run | Implementer context rounds per run | Cost per run |
|---|---|---|---|---|---|
| Small tasks, no skill | 12 | 12 | 5.67 | 0.17 | 0.11 USD |
| Multi-feature tasks, no skill | 8 | 7 | 9.75 | 2.00 | 0.33 USD |
| Trial of skill 1 | 30 | 30 | 8.67 | 1.10 | 0.28 USD |
| Between the trials, no skill | 10 | 10 | 8.50 | 1.30 | 0.27 USD |
| Trial of skill 2 | 30 | 30 | 8.43 | 0.80 | 0.28 USD |

What happened, in order:

1. **Small tasks produced no gap**, and the learner was not called. All 12 runs succeeded, the
   hidden acceptance checks passed 20 of 20, and only 2 runs had a context round.
2. **Multi-feature tasks raised a gap**: `implement.start` / `next:implement.context` in 10 of the
   20 runs recorded so far (8 of the 8 multi-feature runs).
3. **Skill 1** (learner call: 1317 input and 188 output tokens) told the *implementer* to gather its
   context in one pass. It passed the gate and was trialled for 30 runs: 4 of 13 treatment runs
   without a context round against 3 of 17 control runs, P = 0.79, 8.38 against 8.88 model calls.
   It was not promoted. The trial was closed by hand after 30 of its 40 runs to save budget, so its
   automatic retirement at 40 was not observed with real models.
4. The records showed why: 26 of 47 context rounds happened at the first step, and 90 of the 135
   files the implementer asked for had already been read by the planner. The learner prompt did not
   say what each role sees, so it could not know that the planner's reads never reach the
   implementer. The `harness` text and the per-round facts described under
   [Learning cycle](#learning-cycle) were added because of this.
5. **Skill 2** (1838 input and 202 output tokens), proposed after the cooldown, is shown to the
   *planner* and measured at the implementer: "Pass implementation context through each plan step".
   It passed the gate and was promoted by the engine at its sixth look, after 30 runs: 8 of 14
   treatment runs without an implementer context round against 4 of 16 control runs, P = 0.959.
   At the five earlier looks P was between 0.63 and 0.88.

How much that is worth:

- The targeted waste fell. Implementer context rounds per run were lower with the skill in each of
  the four tasks (by 0.5 to 0.8), 0.64 against 0.94 over all runs.
- Total model calls barely moved: 8.43 against 8.44 per run. The arms were unevenly spread over the
  tasks by chance (the most expensive task ran 6 times with the skill and once without); compared
  task by task, the skill saved about 0.3 calls per run, and the planner used slightly more context
  rounds of its own.
- Cost did not fall: 0.290 against 0.266 USD per run, about equal task by task (+0.01 USD). Steps
  that list more context files make the implementer's prompts larger.
- All 60 trial runs succeeded in both arms, so the skill did no measurable harm.
- P = 0.959 is just above the 0.95 threshold, reached at the last of six looks, under a rule that
  promotes a skill without any effect in about 13% of trials. This is one trial on four tasks; it
  is weak evidence for a small effect on the measured signal and no evidence for a cost saving.
- This trial is the reason for the extra requirement on context-round skills in
  [Decisions](#decisions). Under the rule as it is now (fewer context rounds in total) the
  promotion stands: 1.86 rounds per run with the skill against 2.06 without.
- Stage means are not a before/after measure: the stage without a skill between the trials had 8.5
  calls per run, the same as the trial stages. Only the comparison of arms within a trial counts.

The promoted skill stays under the hold-out check (one run in ten runs without it); no real-model
runs were made after promotion, so decay and retirement of an active skill are verified with
scripted models only.

### A second experiment with a cheaper model

The first experiment had little to learn from: the strong model succeeded in almost every run. The
second, run on 2026-11-29 and 30, used `gpt-6-luna` (thinking `medium`; about a twentieth of the
price per token) for planner, implementer and reviewer, and `gpt-6.2-sol` only as the learner. Same
harness, ten fixture tasks (six single-feature, four multi-feature), 490 runs for 5.09 USD, plus 64
runs for a follow-up and a product-path check (5.87 USD in all).

**Learning phase: 250 runs with the library in `auto` mode from the first run**, a learning cycle
after every five or six runs, nobody intervening (2.51 USD for the runs, 0.12 USD for 20 learner
calls with 37,683 input and 3,977 output tokens). What the loop did on its own:

| Event | Count |
|---|---|
| Learner proposals | 20 |
| Admitted to trial (all passed the gate) | 16 |
| Rejected at admission (`library_caps`) | 4 |
| Promoted on trial evidence | 6 |
| Retired `no_measurable_effect` after 40 opportunities | 6 |
| Retired `harmful` (2 of 10 runs succeeded with it, 5 of 5 without) | 1 |
| Promoted skills later replaced by a revision that won its own trial | 2 |
| Still on trial when the phase was stopped | 3 |

The first skill was proposed after five runs and promoted after ten trial opportunities (5 of 5
clean with it, 0 of 5 without); in the rest of the phase its hold-out check read 55 of 56 clean runs
with the skill against 0 of 4 without. It tells the planner that an acceptance criterion may only
name a check from the configured check list — a fact about this harness that the model kept getting
wrong (`next:plan.repair` in 5 of the first 5 runs). The other skills that stayed active concern
search-and-replace edits that no longer match the file after a failed check, and what a plan step
must carry for the implementer.

Replaying the phase offline reproduces all 13 automatic promote and retire decisions in its journal
from the 248 outcome records alone, each at the run where the engine made it and not one run
earlier.

Run success in the phase was 51 of 90 (57%) in the first 90 runs and 113 of 160 (71%) after that.
That is a before/after figure, not a measurement; the measurement is the comparison below.

The four `library_caps` rejections were a defect: the learner chose to show a skill in a situation
that already had one on trial, which it could not know, and the rejection then blocked the same text
later. The `taken` mark and the handling of circumstantial rejections described under
[Learning cycle](#learning-cycle) were added because of this, after the experiment.

**Comparison: the learned library on against off, 240 runs.** The library was frozen after the
learning phase (four active skills; the three unfinished trials removed). Each of the ten tasks ran
12 times with every active skill shown and 12 times with skills disabled, alternating, same model
(2.47 USD). These runs are forced, so they are not recorded as evidence and change no library.

| | Library on | Library off | Difference (95% interval; p) |
|---|---|---|---|
| Runs succeeded | 77 of 120 (64%) | 65 of 120 (54%) | +10 points (−1 to +21; p = 0.12) |
| Model calls per run | 11.65 | 12.82 | −1.17 (−2.07 to −0.25; p = 0.016) |
| Input tokens per run | 60,680 | 68,219 | −7,538 (−12,625 to −2,479; p = 0.005) |
| Cost per run | 0.0097 USD | 0.0108 USD | −0.0011 USD (−0.0019 to −0.0003; p = 0.007) |
| Seconds per run | 160 | 174 | −14 (−27 to −2; p = 0.038) |
| Cost per succeeded run | 0.0151 USD | 0.0200 USD | |

Intervals are bootstrap intervals and p-values two-sided permutation tests, both stratified by task.

What this supports, and what it does not:

- **Efficiency: supported.** With the learned skills the same model needed about 9% fewer calls,
  11% fewer input tokens, 10% less money and 8% less time per run.
- **Reliability: likely, not established.** Ten points more succeeded runs, with an interval that
  still includes zero. A succeeded run cost a quarter less.
- **The gain is on the single-feature tasks.** 60 of 72 succeeded with the library against 45 of 72
  without (one task 12 of 12 against 3 of 12). On the multi-feature tasks it was 17 of 48 against
  20 of 48, and one of them stood at 4 of 12 against 9 of 12, which looked like harm. A follow-up of
  52 more runs on that task and the next-worst one (0.66 USD, chosen after seeing the first result)
  did not repeat it: 8 of 13 against 5 of 13 on the first, 5 of 13 against 6 of 13 on the second.
  Over all 148 multi-feature runs the library made no measurable difference (30 of 74 against 31 of
  74), and in the learning phase's own randomised arms no active skill lowered success on those
  tasks. Skills are judged on all runs of a situation together; nothing looks at task types.
- The learner was a stronger model than the one doing the work. The Scranton integration uses the
  run's own planner model as the learner; the product-path check below did that.
- Hidden acceptance tests exist for two of the ten tasks only; among succeeded runs they passed 76
  of 98 with the library and 69 of 88 without, the same rate.
- Not observed with a real model in either experiment: consolidation, the retirement of an active
  skill by the hold-out check, `no_saving`, and a rollback.

**Product path.** Twelve further runs went through `scranton pipeline "<task>" --project … --yes
--patch --model openai/gpt-6-luna` in a fresh project with `scranton skills on` (0.12 USD). The
supervisor recorded every run and started the learning cycle itself after each one, with
`gpt-6-luna` as its own learner (three calls, about 1,500 input tokens each). All three proposals
passed the gate and went on trial; the first, admitted after three runs, is the same lesson the
stronger learner had found (acceptance criteria may only name configured checks) and stood at 2 of 2
clean runs with it against 0 of 7 without when the check ended. Twelve runs are too few for a
decision; this checks the wiring, not the benefit.

## Limits

- Real-model evidence is two experiments on one fixture project (above). They show the loop finding
  real problems, refusing skills that did not help or did harm, and a learned library that makes a
  cheaper model measurably more efficient and probably more reliable on those tasks. A strong model
  gained almost nothing. Consolidation, decay and rollback were exercised with scripted models only.
- A skill that helps on average could hurt one kind of task. The second experiment found no such
  case that held up, but nothing would detect one: decisions are not made per task type.
- Arms are assigned per run, not balanced across task types. With few runs, an uneven task mix can
  hide or fake a difference in calls or cost.
- An arm says a skill was assigned, not that it fitted the byte budget in every call; the `skills`
  event records what was actually shown.
- `next:` signals blame the previous call of the same role; `next:implement.review_changes` blames
  the last implementer call before the review.
- The hold-out checks (`decayed`, `harmful`) look again after every run, so now and then they
  retire a skill that works (seen in the simulation for a strong skill in two of twelve seeds). The gap then
  reappears and the learner can propose again in other words.
- A proposed skill waits until a human approves or rejects it and holds its situation meanwhile.
- The hold-out check of an active skill needs five hold-out opportunities among the kept records.
  In a situation that occurs rarely it may never have them, and the skill then stays active
  unchecked.
- A trial's 400-run limit counts every recorded run, including runs from an `observe` period.
- Outcomes are per run and binary; a skill that halves a problem inside a run that still shows it
  once is not credited.
- Failure details can contain project text (file names, test names, error lines). They stay in the
  library directory and are sent to the learner model, which is by default the run's own planner
  model.
- A pending local recording can be completed by resuming the run. If a
  receipt could not be saved, inspect the `skills_update_failed` event.
  `skills learn --run-dir` can explicitly ingest a known run. The optional
  model call is a separate operation and may never have started.

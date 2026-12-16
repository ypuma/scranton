# Scranton review

Scranton is strongest when a change has several parts and someone needs to know **what was checked, what reached the project and why work stopped**. For a small fix with a reliable test, start with Pipeline. Choose Team when separate reviewers or parallel work justify the extra coordination.

## What Scranton does well

1. **Keeps implementation and verification separate.** In Team’s default worktree mode, each gate receives a copy of the Developer’s snapshot. If QA creates a cache or rewrites a fixture, those changes stay in its checkout. Integration also checks for overlapping edits in the user’s files. [How integration works](guide/team-roles-gates.md#parallelism-verification-and-integration)
2. **Stops unproductive retries.** Identical file states and repeated failures count as stalls. The Planner can assess less obvious cases. Token limits and a failed-cycle cap bound the work, and the operator can give feedback, retry, skip or abort. [Progress and human decisions](guide/team-roles-gates.md#circuit-breaker-and-human-decisions)
3. **Makes interruptions manageable.** A saved goal can reuse verified milestones, recheck changed work and identify retained edits that need inspection. An interrupted external action can still have an unknown outcome. The operator gets a chance to investigate before acknowledging it. [Goal recovery](guide/cli-reference.md#goal-mode)
4. **Lets people inspect the work locally.** The terminal, browser and desktop show runs and decisions. A final QA check can cite the shell request that supports it. The operator can trace that request to the run journal and see the exit code and recognized test counts. The scripted demo shows a repair cycle without spending model quota. [Try the demo](guide/getting-started.md#try-a-scripted-demo)

## What makes the combination distinctive

- **Two ways to control delivery in one project.** Team can integrate a verified milestone while other work continues. Pipeline can hold a complete diff for approval or export it as a patch. A project conversation can switch engines between requests. [Engine selection](guide/pipeline.md#which-engine-to-use)
- **A second level of QA for saved goals.** Suppose a CSV export passes each milestone, yet the combined program drops quotes. If final QA marks `quoted-field` failed and signs off with `[TEST_PASSED]`, Scranton treats that as a failure. A later report that omits `quoted-field` cannot close the goal. The operator can inspect both the original answer and the effective decision. [Verification rules](EVENTS.md#goal-mode)
- **Trials for project-specific instructions.** With [Pipeline skills](guide/skills.md) enabled, the engine compares runs that received an instruction with runs that did not. It can retire a harmful instruction, and the operator can restore an earlier library revision. Learning is opt-in. The default records outcomes only.

## Improvements from this review

| Area | What changed | What the evidence shows |
| --- | --- | --- |
| Test relevance | Saved goals accept [required Node test names](guide/cli-reference.md#goal-mode). Final QA distinguishes a cited test, inspection and an uncited report. | An unrelated passing test, a skipped CSV test and a clipped report each left the CSV goal paused. A full report with the required passing title cleared it. |
| Goal supervision | **View goal** on the local dashboard shows the objective, open checks, usage across attempts and recovery commands. | The [interruption test](../test/core/goal-resume.test.js) compares the dashboard response with CLI status after a killed process and after recovery. |
| Engine choice | Automatic explains its choice before submission. The CLI has a read-only `auto --explain` command. | In [six live runs](guide/pipeline.md#three-small-tasks-with-a-chatgpt-subscription), both engines passed 12/12 hidden checks. Pipeline used 12 calls and Team used 27. The [32 scripted runs](guide/pipeline.md#repeating-the-offline-comparison) also include a deliberately incomplete edit. The routing rules are unchanged. |
| Undo | [Goal undo preview](guide/restore-points.md#preview-a-goal) projects reversals in order and identifies later edits, blocked paths and unavailable originals. | In a local comparison, all 2,200 file outcomes matched actual undos across 870 disposable scenarios. The [restore tests](../test/core/restore-points.test.js) cover the directory conflicts this exercise uncovered. |
| Desktop | The package check runs a project, reopens it after restarting the server and reruns the delivered tests. The Linux launcher handles an unset XDG Documents directory. | The Linux x64 AppImage and Ubuntu x64 DEB passed 0.9.0 to 0.10.0 upgrades. The local launcher reopened the project on Arch and Ubuntu. The [dashboard checks](DESKTOP-VERIFICATION.md#desktop-status-during-fast-runs) cover a delayed result and an interrupted run. See [results and limits for each package](DESKTOP-VERIFICATION.md). |

## Where to improve next

1. **Check the behavior behind a test name.** A passing title can still hide a weak assertion or a different test with the same name. Compare before and after results for selected regression tests and consider including the test file when the reporter provides it.
2. **Measure engine choices on existing projects.** The [live comparisons](guide/pipeline.md#measurements-with-live-models) cover one Node project and three small synthetic repositories. Repeat the same tasks on several larger projects with a fixed model, budget and hidden acceptance checks before revising Automatic.
3. **Finish native coverage.** Repeat the [host checklist](DESKTOP-VERIFICATION.md#native-host-checklist) on Apple Silicon and Linux arm64. Test the Linux startup fix in a freshly packaged release.
4. **Warn before a restore point expires.** Team retains ten restore points and excludes originals over 16 MiB. Show what a new run may retire while the user can still make an independent backup.

## Which workflow fits

| If the request is… | Start with | What to watch |
| --- | --- | --- |
| Fix a failing parser test | [Pipeline](guide/pipeline.md) | Confirm the intended check ran and review the delivery diff. |
| Change independent modules with specialist review | [Team](guide/team-roles-gates.md) | Check dependencies and the review order. `oscar+hank,angela` runs code and security review together before QA. |
| Finish a migration over several attempts | [Goal mode](guide/cli-reference.md#goal-mode) | Define the end-to-end outcome, set a token budget and inspect the final QA evidence. |
| Diagnose a problem on the computer outside a project | [Assistant task](guide/tasks.md) | Review requested access and the Assistant’s instructions for reversing changes. Team undo does not cover tasks. |

## Evidence and limits

These local exercises complement the checks above.

- **A repair and a stall.** The `flaky` demo recovered on the second attempt at milestone two and completed all three milestones. Both generated tests passed when run directly with Node. In the `breaker` demo, skipping the stalled second milestone blocked the third because it depended on the second.
- **One goal over two attempts.** In a scripted run, a failing check contradicted the closing pass verdict. The goal paused. On resume, Scranton kept the first three milestones, verified the repair separately and attached the new shell reference to the final check. The generated CLI also passed direct checks for adding, completing and listing an item and rejecting an unknown command.
- **Real test processes.** A scripted agent ran six Node test commands. The [goal verifier](../test/core/goal-checks.test.js) rejected a claimed pass for an empty suite, a skipped suite, a failing assertion and a failure whose shell returned zero. Without a required test name, a passing arithmetic suite could still support an unrelated CSV claim. [Named tests](../test/core/goal.test.js) require a shell reference and a matching pass in Node’s standard spec or TAP output.

The [goal tests](../test/core/goal.test.js), [process recovery tests](../test/core/goal-resume.test.js) and [terminal tests](../test/session/terminal.test.js) cover the main decisions. Scripted results establish harness behavior. Live model accuracy, provider costs and native installer behavior require separate measurements.

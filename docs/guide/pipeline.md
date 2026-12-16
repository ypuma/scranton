# Pipeline mode

Use a bounded workflow with explicit check evidence and human control over delivery.

[Back to the README](../../README.md)

## Which engine to use

Use the Pipeline for a task in one project that its checks can verify, whether the request is precise or vague. In a project chat, Automatic selects an engine for every request. “Fix the failing parser test” selects Pipeline when available. “Split the migration into parallel milestones” selects Team. Both runs appear in the same conversation. Choose an engine under Options to override Automatic for one run.

Use Team when you need what only it does: milestones that run in parallel in their own worktrees, extra gates (the Code Reviewer, the Security Auditor or custom reviewers), live instance chat, or a long run that keeps cycling on its own until a human is needed.

You can see the reason in the composer, in Options and in the terminal session before sending. Run `scranton auto "Fix the failing parser test" --explain` to check availability and see the choice without starting a run. Use [the CLI reference](cli-reference.md#commands-and-engines) for the JSON format.

### Measurements with live models

These November 2026 results cover one Node project with hidden acceptance tests the agents never saw (gpt-6.2-sol, medium thinking).

| Task | Engine | Succeeded | Hidden checks | Model calls | Cost per run | Time |
| --- | --- | --- | --- | --- | --- | --- |
| Precise feature (stock reservations) | Pipeline | 5/5 | 4/4 | 6 | $0.14 | 171 s |
| | Team | 5/5 | 4/4 | 45 | $0.74 | 376 s |
| Vague request ("make it reliable") | Pipeline | 6/6 | 6/6 | 8 | $0.22 | 263 s |
| | Team | 6/6 | 6/6 | 41 | $0.75 | 339 s |
| Long task (seven features, 3 runs Pipeline / 2 runs Team) | Pipeline | 3/3 | 8/8 | 14 | $0.53 | 549 s |
| | Team | 2/2 | 8/8 | 75 | $0.98 | 1143 s |

Team wrote somewhat more tests (about 27 against 24 on the vague task). The sample is too small to establish small quality differences.

On the long task, Team reused about 70% of its input from the provider's prompt cache. A Team run before the cache and QA fixes cost $1.85 and took 1656 s, after five QA rejections over edge cases no user would produce.

### Three small tasks with a ChatGPT subscription

On 14 December 2026 both engines solved the same three [Node fixtures](../../scripts/compare-engines.mjs) using Scranton’s automatic OpenAI selection, `gpt-6.2-sol`, with medium reasoning. Each engine started from a fresh repository with one failing example. The model chose the edits. Only the implementation file could change. Pipeline went through its plan and delivery gates. Team used one milestone and the QA gate.

| Task | Pipeline calls | Team calls | Pipeline time | Team time | Hidden passes per engine |
| --- | ---: | ---: | ---: | ---: | ---: |
| CSV escaping | 4 | 9 | 26.0 s | 30.4 s | 4/4 |
| Duration formatting | 4 | 9 | 33.4 s | 35.4 s | 4/4 |
| Stock reservation | 4 | 9 | 24.3 s | 29.8 s | 4/4 |
| **Total** | **12** | **27** | **83.7 s** | **95.6 s** | **12/12** |

Both engines passed all three visible tests after delivery. A separate offline check also passed 9,331 CSV strings, 86,404 durations and 11,716 stock and quantity pairs per engine. The hidden cases stayed outside the working repositories.

The six runs used 39 of 60 allowed [ChatGPT plan calls](https://developers.openai.com/siwc/token-sharing-open-source/sign-in). The test excluded paid API access. Each call returned HTTP 200, reached a completion event and matched the engines’ usage records. The temporary test bridge logged 36 stream aborts and one unspecified error. In an offline control, closing the stream after a complete response reproduced both error types depending on timing. The client rejected a truncated response. The live log lacked a code for the unspecified error, so its exact cause is unknown.

Elapsed time includes orchestration and checks through delivery, including Python startup for Pipeline. There was one run per engine per task. The difference in calls is useful for these tasks, but this sample cannot establish typical speed, cost or reliability across projects. Automatic routing is unchanged.

### Repeating the offline comparison

From a checkout with Node 24, Git, Bash and the prepared Pipeline environment in `.scratch/pipeline/venv`, run `node scripts/compare-engines.mjs --samples 4`. This [local comparison](../../scripts/compare-engines.mjs) creates fresh Git repositories under `.scratch/pipeline/compare-*`. It runs only its own fixtures on the host. It uses scripted providers and requires no accounts. The output directory contains individual runs in `samples.json` and aggregates in `summary.json`.

Both engines receive the same task and scripted edit. Each public example must fail before the run, then pass both inside the workflow and in the delivered workspace. The harness checks the delivered files and runs four more examples kept outside each repository. It alternates which engine goes first. The 14 December 2026 verification used Linux x64, Node 24.22.3 and Python 3.14.10.

| Repository | Team median | Pipeline median | Team calls per run | Pipeline calls per run | Hidden passes per engine over four runs |
| --- | ---: | ---: | ---: | ---: | ---: |
| CSV escaping | 604.5 ms | 4,916.5 ms | 9 | 4 | 16/16 |
| Duration formatting | 590.5 ms | 4,866 ms | 9 | 4 | 16/16 |
| Stock reservation | 587 ms | 4,844 ms | 9 | 4 | 16/16 |
| Incomplete CSV edit (negative control) | 599 ms | 4,967.5 ms | 9 | 4 | 4/16 |

The control handles commas alone. Both engines deliver it because the public example passes. The hidden cases catch broken quoting and line breaks. The harness rejects a run if this control unexpectedly passes.

Timing starts after fixture creation and ends at delivery. Team runs its orchestrator in process. Pipeline starts Python three times for the initial run and the two scripted approvals. Tool turns and edits are predetermined. These measurements show local workflow overhead. They cannot establish live model quality, latency or cost, and the routing rules remain unchanged.

## Pipeline workflow

Pipeline chats use a separate Python/LangGraph engine. It plans, edits, and checks a private snapshot, with plan and delivery gates. With `auto_low_risk` enabled, only plans with no risk flags can be auto-approved. No flags does not mean the plan is safe. Revised plans always require renewed approval. Bounded replanning and parallel steps use private lanes with checks after integration. See the [Pipeline reference](../PIPELINE.md), [engine CLI](../../engine/README.md), and [architecture](../../engine/docs/ARCHITECTURE.md).

The host bridge `tools/pipeline-complete.js --provider P --model M [--thinking T] <request.json> <response.json>` uses Scranton's own LLM clients and credential store for a completion with `tools:[]` and no agent session. The supervisor reports `via:"bridge"` and sets `provider:"command"`; compatible API-key accounts can still use `via:"direct"`. Model calls stay on the host regardless of the check sandbox. Local/scripted tests check the bridge; historical Pi smoke tests do not verify this transport.

## From the terminal

```bash
scranton pipeline "Fix the failing test" [--workspace DIR] [--check "test=npm test"] [--model openai/gpt-6.2-sol]
scranton pipeline "Fix the failing test" --data DIR --project ID [--chat ID]
```

Without `--project`, the CLI uses the project that holds the current folder (or `--workspace DIR`) in the desktop app's data folder, and registers the folder as a project the first time, so the run also shows in the app. A folder that contains registered projects is refused. With `--data DIR --project ID` it uses that Registry project. It starts a project chat, or continues an existing one with `--chat ID`. It prints model calls, edits and check results as they happen. It shows the plan and the delivery diff and asks for approval; type feedback instead of `y` to reject with that comment. `--yes` approves both gates and is required without a terminal. `--patch` keeps the result as a patch file instead of applying it. Checks come from `--check ID=COMMAND` (repeatable) or from detection; without checks the result is not test-verified. Models default to the Planner (planner), Developer (implementer) and QA Tester (reviewer) settings. Checks run in the Scranton sandbox (bubblewrap on Linux). On macOS, use `--sandbox host --trusted-host` (or Docker) until a native check sandbox exists there. Ctrl+C cancels the run.

## Check and setup sandboxes

New Pipeline runs default to Scranton's native sandbox for checks and setup, on Windows and Linux. On Linux, checks run under bubblewrap without network and see only the run's private workspace as writable; credential folders and other chats are hidden ([details](../ISOLATION.md#pipeline-check-and-setup-isolation)). On Windows, default `low` leaves networking on and ordinary Medium-integrity Windows files readable. `strict` blocks networking for checks and setup and permits only reads accessible to the AppContainer. If setup needs networking but checks must stay offline, explicitly select Docker. Docker has its own image, built locally using **Build sandbox image**. Only Docker mounts `/workspace/.pipeline`; native setup outputs stay in the working folder. An unavailable selected mode stops the launch. Explicit trust is required for real host runs; host mode is not OS isolation.

Remaining work includes native macOS support, a Strict setup network capability, renewed trust confirmation for old host runs, clearer typed helper errors instead of Exit 125, and less relabeling work for large folders. Read the full [sandbox limits](../ISOLATION.md#pipeline-check-and-setup-isolation).

## Evidence and optional guidance

The scripted demos cover the basic flow, replanning, parallel steps, and evidence checks without model calls. **Evidence checks** (`demo --scenario evidence` in the Python engine; HTTP `demoScenario:"evidence"`) rejects and repairs a blind plan (`unseen_target`) and a false absence claim about `add` (`false_absence`, with hits). At delivery, the baseline supports a `demonstrated` criterion alongside a `met_not_demonstrated` criterion; `criteria_not_demonstrated` is set, `grounding_violations` is not. The run succeeds after both approvals. The demo requires `enforce`; `--grounding observe` produces CLI Exit 2 or HTTP 400 when the equivalent HTTP option is set. See the [full example and recorded R9 scores](../../engine/README.md#evidence-demo-abgewiesen-repariert-trotzdem-erfolgreich).

Python grounding validates shown evidence, absence claims, and criteria. Evidence distinguishes demonstrated effects from already-passing checks. A counterfactual probe first requires passing test checks with the change, then a failure without it (including import failures). Absence is scoped to policy-allowed files: `missing_file` matches names only, including existing directories; non-text files are excluded only from symbol content searches. Empty coverage remains `unverifiable`.

Full overwrites always require a current, untruncated full read shown to the model; otherwise Python reports `unseen_edit` with a hint to use `replacements`. The exception for Python reads that cannot be shown in full only applies to `replacements`/`delete` and still requires part of the current file to be shown. Model-requested reads are removed before Python's own reads when making room. An `approve` contradicting the reviewer's own `not_met` assessments or `blocking` findings is invalid output. An otherwise consistent `approve` against an unmet Python check criterion enters bounded review revision, not output repair.

The judge-free `eval --pack core` suite and opt-in **Procedural guidance (experimental)** with offline `evolve` are separate features. Guidance is off by default and does not displace evidence or change permissions or graph edges. The final gateway cap accounts for the actual rendered guidance bytes within their own allowance, in addition to the base budget. `evolve` retains rejected rounds in full in both JSONL histories; only their refiner-prompt copy is compacted to 2 KB per line.

The delivery flag `grounding_violations` only reports violations accepted under `observe`. Repaired `enforce` violations still affect the score and counts, not that flag. Grounding, guidance, and offline evolution were tested with scripted models, not live models. See [engine regression and opt-in instructions](../../engine/README.md) and the [design rationale](../../engine/docs/ARCHITECTURE.md).

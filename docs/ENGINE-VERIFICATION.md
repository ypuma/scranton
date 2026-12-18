# How to verify Scranton's engines

A good run should make the intended change, show why it is acceptable, and leave the user in control after a failure. A faster run that loses the last page of a file, treats a skipped check as a pass or repeats an external effect has failed.

This guide describes the decisions that matter when changing an engine. The [experiment index](../evidence/README.md) in the source checkout lists the commands and prerequisites. Record the source revision and local patch when comparing builds. The desktop bundle excludes the test harness.

## Who may act

| Boundary | Authoritative state | Check before taking action |
|---|---|---|
| Admission and control | Registry reservation, live owner and workflow or graph state | Refresh under the appropriate lock. A cached list can draw a screen but cannot authorize a launch, answer, stop or release. |
| Team | The workflow and its ordered tool results | Validate the role's tool list, arguments, deadline, budget, approval and target revision. Use the same step on replay. |
| Pipeline | Python checkpoints, recorded decisions and private Git objects | Treat model responses as proposals. Validate their structure, paths and scope. Check the current gate digest before resuming. |
| Source updates | Current source identity, expected bytes, permissions and the delivery journal | Serialize cooperating writers across engines. Verify destination revisions and the exact proposed changes. Record a terminal receipt. |
| Results | Observed tool outcomes, check output and accepted delivery | Keep active work, requests, denials, skipped work, uncertain effects and confirmed successes distinct. Surface incomplete evidence to the user. |

Team fits iterative work that needs direct tools and conversations. Pipeline fits a staged change with a baseline, explicit acceptance criteria and an inspectable patch. Routing is a suggestion. The user can choose the engine. A single execution loop would have to reconcile two different contracts for external effects, approval and recovery.

### Team tools

1. A response cut short by an output limit runs zero tools. A final report cannot smuggle an extra action past the turn cap.
2. Validate and normalize before asking for approval. Bind the decision to the worker, workflow, step and call. If the stored answer differs from the submitted one, report the conflict. An approval alone says nothing about whether the command ran.
3. Process calls in order. A check can veto work at launch or between preparation and mutation. After an uncertain effect, withhold subsequent effects until the model has seen the result. A failed edit makes a later check on the old bytes unsuitable as final evidence.
4. A read counts only for bytes returned to the model on the same revision. A sibling read in the same response is too late to justify overwriting that file. A full rewrite after partial context requires an explicit regeneration request or a fresh complete observation. Exact edits remain available. No option waives conflict checks.
5. On recovery, replay recorded results. Reconcile guarded writes against their recorded intent. An interrupted command without an outcome stays uncertain. Automatically trying it again could duplicate an external effect.

See the [dispatcher](../src/core/agent/README.md#tool-execution), [file and search tools](../src/core/tools/README.md), [durability contract](../src/core/durable/README.md) and [OS boundaries](ISOLATION.md). A role with a permitted shell has the powers of that shell inside its execution environment. File tool observations do not govern arbitrary commands.

### Evaluating MCP Code Mode changes

Run the [Code Mode checks](../evidence/README.md#mcp-code-mode-on-linux-and-macos) against source on Linux and macOS. For a signed Mac bundle, record its digest and the verifier revision. Use the bundled `scranton-node` and pass the app path to exercise the shipped modules.

For each Assistant and Developer batch, the verifier approves IDs 1 and 3 and denies ID 2. The API must reject a decision for the parent step and a late attempt to reverse the denial. The server log must show IDs 1 and 3 once each, with no request for ID 2.

Require successful file and loopback probes before isolation, then the expected OS errors for the same targets under isolation. A skip or timeout cannot prove enforcement.

The [comparison](../evidence/README.md#compare-two-engine-commits) stops on a changed outcome. With `identicalInputs`, use the timing spread to estimate noise under comparable host load and toolchains.

### A minimum for a specific tool decision

Consider a nonempty file split into **n** one-line pages of one unchanged revision. In the file tracker, enable writes, file review v2 and compaction policy v1. Read a subset **R** in one retained exchange and another subset **L** in later calls. The tracker may now discard the first exchange. Read any further subset **M** (possibly empty), then request a plain replacement on the next response. There are no edits, byte fragments, explicit regeneration flags or other files in this model.

The pair **(L, L ∪ R)** is sufficient to answer every such continuation. After removal, check whether **L ∪ M** covers the file. Otherwise check **L ∪ R ∪ M**. Each page belongs to one of three classes. It can be unseen, visible only in the retained exchange, or visible even after removal. These possibilities give at most **3ⁿ** different answers across all continuations.

They are all necessary. Take any two different pairs. Choose removal or retention so that their visible sets differ. One set contains a page missing from the other. Read the complement of that set. One history now covers the file and the other still lacks that page. Merging their states must give a wrong answer to this continuation. Every pair is constructible by reading its retained-only and later pages. With an empty retained exchange, removal changes nothing.

For six pages, `node evidence/verify-read-coverage.mjs .` checks all 4,096 prefixes, both retention decisions and all 64 later read subsets. It tests a write in the same response and on the next one. It separately checks replay of each prefix in both retention states. There are exactly **729** distinguishable coverage states, requiring at least ten bits for a fixed-size representation. The checker constructs a separating continuation for every pair of states.

This bound applies to an exact decision on one revision with a single optional exchange. It establishes no minimum for a lossy policy or for an entire checkpoint. The implementation allocates up to 64 disjoint intervals independently to each coverage set. In a sequence of 128 whole pages, 64 separate groups already require at least 63 separating gaps. A 65th group would require 129 pages. The checker exercises two views simultaneously at the 64-interval limit and verifies both outcomes after removing or keeping the exchange. Reading alternating lines of a 130-line file can lose one interval. The test requires the tracker to refuse the replacement until the requested page is read again.

### Pipeline work

The Node supervisor owns admission, process lifetime and credential routing. Python owns the graph, workspace and checks. A resumed run can finish a local decision without a model login. A step requiring a model still needs a compatible account and destination. Command providers do not get an independent tool loop.

Only ready, disjoint steps can use separate lanes. Each lane gets a private copy. Merge in plan order and check the combined result. Review large patches in pages and retain individual findings, even when the working summary is short. Missing checks, incomplete test output and an unsupported failure comparison cannot establish that a criterion passed.

For a proposed test that appears to distinguish the change, run the candidate and a control with the implementation restored. Use fresh copies and reverse the order for confirmation. A budget shortfall or contradiction leaves the evidence unconfirmed. This costs more than reusing one dirty checkout but removes an important source of false evidence.

For apply delivery, bind the decision to the reviewed patch and evidence. Reconstruct the approved files from immutable objects. A later edit to the private worktree cannot silently replace them. Check the source, record intent before modifying it, then use file-specific receipts to finish, recover or undo. A new editor save can force a conflict. Preserve it and report the incomplete operation. An interrupted multi-file change can be visible until recovery.

See [Pipeline](PIPELINE.md), the [graph](../engine/docs/ARCHITECTURE.md), [controls](CONTROL.md) and [learning rules](SKILLS.md).

## Evidence and decision rules

The following measurements are development comparisons on an Apple M4 Pro running macOS 27.2.1, Node 24.22.3 and CPython 3.14.10. Earlier implementations and intermediate variants were run against the same inputs within each comparison. Performance figures are observations on this host. They are unsuitable as absolute thresholds on another machine.

| Question | Comparison | Decision |
|---|---|---|
| Can a previously failing suite hide a new regression? | Across 5,766 complete pairs of real reporter outputs, comparing name sets missed 1,242 regressions and falsely blocked 211 pairs. Counting duplicates still missed 567. The structured comparison matched all expected outcomes. It declined all 98 incomplete pairs. | Keep reporter identity and completeness. Exercise Node spec and TAP, pytest, Cargo, Go and Jest with `verify-check-comparison.py --extended`. Identical visible names can still be ambiguous. |
| Would scheduling all Team reads concurrently be faster? | With 23 samples, a four-way prototype reduced median time for 16 short native searches from 122 to 41 ms. Sixteen 8 MiB reads went from 48 to 40 ms with higher peak memory. The prototype omitted approval, replay and observer behavior. | Keep ordered dispatch. A replacement must also pass the interrupted-step, veto, budget, approval and revision tests before speed counts. |
| Should the model receive references instead of repeated tool results? | In 2,533 scripted requests, exact duplicates accounted for 18,987 of 1,010,575 tool-result bytes. Two context-pressure fixtures dominated the repeats. | Keep the actual evidence. Revisit if representative traces show material savings without losing context. These bytes cannot predict provider charges. |
| Is the delivery journal worth the cost? | On 1,000 changed files of 512 bytes, seven samples per variant gave median delivery times of 1,622 ms before, 1,061 ms with file-specific receipts, and 727 ms after eliminating redundant reads. Repeating the operation went from 1,187 to 67 ms. | Keep the receipts and shared writer lock. The fault tests separately check interruption, recovery, undo and editor saves. |
| What does stronger confirmation cost? | For 5,000 small files a successful confirmation took about 1.52 s against 0.93 s with a reused checkout. For 192 MiB of larger inputs the APFS copy path took 116 ms against 127 ms. | Accept the small-file cost within the evidence budget. A supported copy-on-write filesystem helps. Other filesystems can behave differently. |

### Selecting history without importing samples

Pipeline has to inspect each saved status to establish chronological order. It reads descriptions of the three most recent real turns and searches back for the latest usable real plan. Without a trusted index, an older run can supply that plan even when a status omits its revision. An excluded demo cannot take a slot or supply a plan. The file reader checks each path component for links, verifies the canonical path on both passes and matches file identity before and after the read. Windows retains the per-component junction check.

In seven rotating trials with 500 synthetic turns and only the oldest plan, the earlier implementation took 170 ms median. A filter that read all 500 requests took 293 ms. The current reader opened four requests in 46 ms. The complete projected history matched for all three real-work scenarios. With three demos added, the original selected the wrong turns. The new reader selected the same real turns as the exhaustive filter. Cumulative explicit `Buffer.alloc` requests for the older-plan case fell from 530 MB to 115 kB. Peak memory is a separate measurement. Run `SAMPLES=7 node evidence/bench-pipeline-selection.mjs <earlier-checkout> .` to repeat the comparison.

### Keeping the last tool exchange

The reader comparison used 60 fixed combinations of large and small files, two window sizes and a trigger at 12,000 estimated tokens. It compared each result with the exact bytes in the following main request. Each workload used the same sequence of file requests. Input usage was simulated from serialized size.

| Policy | Exact results delivered out of 720 | Summary calls | Serialized context |
|---|---:|---:|---:|
| Summary alone, with growth threshold | 508 | 212 | 20.33 MB |
| Keep results until the next summary | 720 | 320 | 30.76 MB |
| Remove the exchange after one use | 720 | 208 | 23.50 MB |
| Remove it only when space is needed | 720 | 208 | 26.33 MB |

The one-use variant lost earlier pages during multi-turn reads and refused a valid edit after inspecting another file. The last policy kept those workflows working for about 30% more serialized context than a summary alone. [Mutation and continuation tests](../test/core/agent/context-retention.test.js) check follow-up writes and targeted edits to the same file after the first read leaves context. In 81,000 sequences of short page reads, the live policy and the replayed coverage agreed with a byte-level reference, including 1,680 decisions that lost full coverage after removal. A single batch can still exceed available space. This comparison says nothing about how often real models will ask for the files again. The byte counts include repeated prefixes and cannot predict provider billing.

### When two Pipeline lanes help

`bench-pipeline-lanes.py` alternates the order of the variants and discards a warm-up pair. Each timed cell is the median of six trials between the two approvals. The fixture has two independent edits, five scripted model calls and real isolated checks. Each lane policy had to deliver the same patch and pass a further 441 input pairs. The delay applies to each implementer response.

| Additional files | Delay per response | Sequential | Two lanes |
|---:|---:|---:|---:|
| 0 | 0 ms | 892 ms | 1,156 ms |
| 0 | 250 ms | 1,490 ms | 1,456 ms |
| 0 | 1,000 ms | 2,997 ms | 2,205 ms |
| 500 | 0 ms | 943 ms | 1,527 ms |
| 500 | 250 ms | 1,562 ms | 1,815 ms |
| 500 | 1,000 ms | 3,048 ms | 2,575 ms |

The two-lane graph ran six checks against five sequentially. Copies, isolation, checkpoints and the integrated check can outweigh the time saved by overlapping model calls. Keep the configured lane cap and the independence rule. Avoid inferring a universal break-even point from this fixture.

## Repeating the checks

Run the profiles in the [experiment index](../evidence/README.md) one at a time. Use the same files, approvals and independent checks on both sides. Inspect negative controls. Check the amount of work and the outputs before comparing times. Keep per-sample times so a slow run cannot disappear into an average.

- **Finite checks** compare read intervals, split lines, secret masking, glob behavior and reflection packing against independent or historical oracles. Exhaustive means every member of the generated domain. A previous implementation is a valid reference only for behavior that should stay unchanged.
- **Fault checks** terminate real processes around writes and decisions. Compare the resulting bytes, ownership, replay and public status. A process kill does not model power loss. A database receipt cannot make arbitrary external effects exactly once.
- **Host checks** launch tools with real OS isolation and the installed runtimes on disposable projects. Verify both denied and successful work, source application and undo. Test each supported platform separately. The macOS results do not establish Windows, Linux or Docker behavior.
- **Model checks** use scripted or loopback responses. They can test prompt limits, tool ordering, protocol parsing, retries and credential changes. They cannot establish live model quality, service reliability or optimal routing for a new task distribution.

A proposed replacement wins only if it preserves those contracts and improves a stated workload at acceptable cost. Name the workload, the failure that would disqualify the change and the measurements that would change the decision.

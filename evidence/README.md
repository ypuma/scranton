# Checking the Scranton engines

Use these experiments to reproduce a specific claim or investigate a regression. The current design and its limits are in [Engine verification](../docs/ENGINE-VERIFICATION.md). The regular suites remain in [test](../test) and [engine/tests](../engine/tests). The desktop build excludes this directory.

## Running the checks

Work from the repository root in a disposable checkout. Use Node 24, Git, the installed JS dependencies and a local disk. The POSIX profiles that run Python expect the pinned Pipeline environment in `.scratch/pipeline/venv` with pytest. For macOS, use the same Python as the desktop build and supply the shipping versions of `rg` and `fd` on PATH for development checks. Native checks need a host that can actually launch the platform sandbox. Run suites one at a time. Avoid concurrent performance measurements.

```sh
node evidence/check.mjs engine
node evidence/check.mjs recovery
node evidence/check.mjs extended
node evidence/check.mjs parity "$TRUSTED_REFERENCE_CHECKOUT"
node evidence/check.mjs mac
node evidence/check.mjs mac "/Applications/Scranton.app"
```

The driver runs the checks sequentially, gives each process an isolated home, credential paths and temporary directories, and writes under `.scratch/pipeline/evidence-*`. It prints the directory first. Read `report.json`, the individual `.out` files and `.err` logs together. A pass requires successful exits and the expected amount of work. Each report includes script hashes. Preserve the source revision, local patch, exact runtime and test inputs alongside results. A script hash alone cannot identify the application under test.

In bundle mode the macOS profile checks the code signature before and after the run. The report includes the code directory hash and a SHA-256 digest of paths, modes, link targets and file contents below `Contents`. To require the same build at a second location, set `SCRANTON_EXPECTED_BUNDLE_SHA256` to the first report's `bundle.sha256`. Use a trusted build. A local signature alone does not establish provenance.

The bundle checks include all 238 source recovery cases with frozen change times under the shipped, isolated Python interpreter. They use the package's own engine code and keep all scratch files in the checkout. The desktop check starts the actual `app-server` executable with the Mac shell's arguments, working directory, helper and a simulated Finder search path in a new private home. It verifies assets, two Team workflows, rejected stale decisions, clean exit on quit and EOF, and a Pipeline decision after each restart. The script does not drive the native window. Agent shell commands in the Team fixture require a project Node installation on the Mac search path. This is separate from the embedded `scranton-node` that runs the engine. Search tests require both bundled `rg` and `fd` and check which backend answered.

| Profile | What is exercised | What to look for |
|---|---|---|
| `engine` | Read coverage and pagination, context pressure, masking across boundaries, reflection packing, goal evidence, control of interrupted runs | Results match independent comparisons. Ambiguous goal evidence is blocked. |
| `recovery` | Lease publication, provider waits, durable tool checkpoints, concurrent JS and Python writers, file delivery, skill append and graph recovery | Child processes deliberately exit. Check the surviving bytes, status, claims, history and replay results. |
| `extended` | Competing context writers, live journal, slow cancellation, private working directories, probe order, native test reporters, Dreams and project deletion | The runner starts subprocesses and generates thousands of temporary files. Reporter fixtures use Node and pytest. Allocation checks also use native isolation on macOS. |
| `parity` | Glob matching, event replay at every prefix and after reconnect, routing with and without Pipeline | Use a separate **trusted** checkout with compatible glob, reducer and selector exports. Its code executes locally. The previous revision is an oracle for unchanged behavior only. |
| `mac` | Native search and Team tools, real acceptance gates, exact file contents and final delivery receipts on scripted Pipeline demos, loopback provider rotation | With a bundle path the executable and application modules come from that bundle. Without it the development checkout is used. Neither exercises a paid model or an installer. |

`routing-examples.json` contains 144 distinct English and German examples proposed by Claude Code for a frozen selector comparison. They are synthetic, subjective labels. The runner reports wrong choices, gains and losses. It checks selector consistency and the fallback if Pipeline is unavailable. The score is descriptive. Keep further evaluation sets separate from examples used to tune a selector.

## Reproduce an interrupted source delivery

The recovery profile includes 238 cases at 41 interruption points. It kills a child during real writes, sometimes kills recovery itself, then checks two replays. The oracle compares every remaining file's name, contents and permission bits, including the absence of an editor-deleted file. The link cases force an unsupported exclusive rename for the new file and exercise the real hard-link fallback. A missing target after a link intent is ambiguous and must produce a conflict.

For a separate check, simulate a filesystem that reports one change time for every write. Use the same isolated scratch environment as the recovery profile.

```sh
PYTHONPATH="$PWD/engine/src" .scratch/pipeline/venv/bin/python evidence/verify-source-delivery.py --extended --freeze-ctime
```

Add `--original` to compare the original 184 cases on two revisions. Set `PYTHONPATH` to the chosen trusted source tree and use the same verifier for both. `--measure` keeps mismatches in the JSON report and is for comparisons only. Reaching a fault boundary remains mandatory. This experiment covers process death and edits between runs. It cannot establish power-loss safety, or protect against an external writer that changes an existing file after its final check.

For two successive interruptions, run the companion probe from the same directory.

```sh
PYTHONPATH="$PWD/engine/src" .scratch/pipeline/venv/bin/python evidence/verify-delivery-replay.py
```

It uses the same four files and fault injection functions. The 3,028 trials exercise 96 pairs of apply boundaries and 196 pairs with an injected final write failure. Both crashes can precede that failure, so those trials keep the injection active on the first replay. The check freezes both file timestamps, counts substitutions in the worker and replay processes, and checks file contents, modes, editor inode identity and the two recovery receipts. It records hashes of the two scripts and the three engine modules they load. Run either probe with the app's Python and `-I -B` before the script plus `--bundled` after it to check the packaged modules instead.

## MCP Code Mode on Linux and macOS

From the checkout, run `node evidence/verify-code-mode.mjs` on Linux or macOS. Source checks require Node 24, Git, writable project scratch and local loopback access. Linux requires `/usr/bin/bwrap` with working user, PID and network namespaces. The gate fails if the isolation probe fails. The Linux boundary test in `node --test test/core/mcp/runner.test.js` skips when isolation is unavailable unless `SCRANTON_REQUIRE_POSIX_SANDBOX=1` is set. On both platforms the boundary tests first show that an ordinary child can read, write and connect to a loopback listener. They repeat the same operations under the OS policy and require all three to fail.

macOS requires `/usr/bin/sandbox-exec`. To verify an installed macOS bundle, use its own Node executable from a checkout.

```sh
app=/Applications/Scranton.app
"$app/Contents/MacOS/scranton-node" evidence/verify-code-mode.mjs "$app"
```

The test creates a disposable home, personal MCP profile and workspace. It uses a scripted model, a local stdio server, real Team workflows, native isolation, SQLite and the HTTP approvals endpoint. It checks both eligible roles, one denial in a parallel batch, secret masking, store reuse and network-off exclusion. The byte counts measure synthetic intermediate text and selected tool output. They exclude prompts, tool definitions and model-generated code.

## Compare two engine commits

Use two trusted local Git revisions with Code Mode and the same root dependency lock as the checkout. The command executes their code. It reads committed files, so commit the candidate on a local branch before measuring it. Have Node 24, Git, tar and the platform sandbox available. Stop other test runs first.

```sh
mkdir -p .scratch
node evidence/compare-engine.mjs "$REFERENCE" HEAD 6 > .scratch/engine-comparison.json
```

Choose an even count from 4 to 20. Both sides use this checkout's fixtures, benchmark scripts and installed dependencies. One warm-up per side precedes the timed pairs. Each pair reverses the order of the previous pair. The check stops on a failed assertion, missing sample or changed workflow outcome.

Assistant and Developer samples time one scripted workflow each, including the fixture's delay and local approval polling. Inspect, revise and finish samples each summarize 15 SQLite runs. Compare the median and range **within** a metric. Positive changes mean longer execution. When `identicalInputs` is true the comparison estimates measurement noise for the selected files. Timings are advisory. Capture host load and throttling separately.

## Longer investigations

The standalone scripts accept local paths to trusted source trees and may inherit the shell environment. Use a disposable profile with no real provider credentials, production database URLs or user Hive paths. Set `SCRANTON_CREDENTIALS_DIR` and `PI_CODING_AGENT_DIR` to separate empty project-local directories and run with the pinned Python environment when needed. For the Python commands below, set `PYTHONPATH` to the checkout's `engine/src`.

| Question | Entry points |
|---|---|
| How much read history must an exact overwrite decision distinguish? | `node evidence/verify-read-coverage.mjs .` checks whole lines, byte fragments, revision changes, retirement and replay. It separates every pair of states in the [six-page model](../docs/ENGINE-VERIFICATION.md#a-minimum-for-a-specific-tool-decision) and checks the interval capacity boundary. |
| Which tool commits survive a hard exit? | `verify-agent-checkpoints.mjs` for the larger matrix. The recovery profile uses `--rescue`, extended uses `--retire`. Use `--retained` to check a single retained exchange, and `--compact` for the summary-only path. `verify-skill-history.py --stride 1` checks every append position. |
| Which evidence survives a summary? | `verify-context-turns.mjs` explores short provider response sequences. `bench-context-retention.mjs [trusted-root ...]` compares exact results reaching the next main request and the serialized context cost on fixed tool traces. Add `--grid` for 60 combinations of batch sizes and window limits. |
| Can reads run in parallel while preserving semantics? | `bench-read-scheduling.mjs` compares alternative schedules. `bench-agent-tools.mjs`, `bench-agent-workflow.mjs`, `bench-agent-readers.mjs`, `bench-read-pages.mjs`, `bench-agent-search.mjs` and `bench-agent-mutations.mjs` isolate the costs of actual operations. |
| How do streams, secrets and persistence affect latency? | `bench-llm-stream.mjs`, `bench-diagnostics.mjs`, `bench-shell-output.mjs`, `bench-team-journal.mjs`, `bench-durable.mjs`, `bench-dbos.mjs`. DBOS comparisons require a dedicated disposable PostgreSQL instance. |
| Are repeated writes counted once? | `bench-written.mjs [trusted-root ...]` rotates reducer builds and compares write and edit events with a Set of successful paths. Includes old and tracked events. Bytes measure V8 serialization of the path index, excluding other state. |
| How much work reaches the UI? | `bench-chat-projection.mjs`, `bench-replay.mjs`, `bench-git-review.mjs`. `replay-workload.mjs` builds deterministic input for the reducer and replay verifier. |
| Can a status publication interrupt project listings? | `node evidence/verify-pipeline-publication.mjs . 18000` replaces one record while another thread lists the chat. The number of detached inodes depends on the filesystem and scheduling. The deterministic lookup and cache tests are in `test/server/pipeline-lifecycle.test.js`. |
| Can the UI stay responsive during registry writes or removal? | `bench-registry.mjs`, `verify-registry-activity.mjs .`, `bench-pipeline-history.mjs . 9`. The activity probe has host-specific timing thresholds. Keep the times and machine details with the result. The history probe needs a version with the registry brief cache. |
| What does prompt history cost? | `bench-pipeline-selection.mjs [trusted-root ...]` rotates the variants across the same synthetic chat. It checks selections, hashes the full projected prompt and counts explicit Buffer.alloc bytes and request files opened. The last root is the comparison reference. |
| Which Pipeline cost dominates? | `bench-pipeline-start.py`, `bench-pipeline.py`, `bench-pipeline-process.py`, `bench-direct-transport.py`, `bench-pipeline-journal.py`, `bench-pipeline-inspect.mjs`, `bench-pipeline-grounding.py`, `bench-pipeline-redaction.py`, `compare-pipeline-context.py`. |
| What does private execution cost? | `bench-team-commands.mjs`, `bench-pipeline-macos.py`, `bench-pipeline-git.py`, `bench-source-delivery.py`, `bench-pipeline-lanes.py`, `bench-pipeline-probe.py`. `verify-check-comparison.py --extended` additionally runs local Go, Cargo and Jest reporters. |
| How do longer histories affect learning? | `bench-dreaming.mjs`, `bench-reflection.mjs`, `bench-skill-history.py`. |

For a comparison, pin the same input and host settings, alternate the order of the variants and record cold and repeated samples separately. Check bytes, accepted decisions and observed work before interpreting times. An earlier implementation can look fast because it returned incomplete results. Resident memory in one process excludes child processes unless the benchmark explicitly accounts for them. Interrupted-process checks do not simulate a power failure, device loss or arbitrary external side effects.

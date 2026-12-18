"""Compare sequential and parallel graph execution on the same approved two-edit demo.

Only the scripted implementer delay, independent file count and lane cap vary.
Time gate-to-gate work separately from initial planning and applying the patch.
Run from the root with the pinned Pipeline environment and PYTHONPATH=engine/src.
"""
import argparse
import hashlib
import json
import os
import shutil
import statistics
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from unittest.mock import patch

from scranton_pipeline import runner
from scranton_pipeline.agents.providers import ScriptedChatModel
from scranton_pipeline.demo import fixture


def approve(run, status, gate, sandbox):
    assert status.status == "awaiting_approval", (status.status, status.failure)
    assert status.pending["gate"] == gate
    assert status.sandbox["mode"] == sandbox and status.sandbox["isolated"] == (sandbox == "scranton")
    return runner.resume(run, gate=gate, digest=status.pending["digest"], decision="approve", trust_host=sandbox == "host")


def trial(parent, sandbox, files, delay, lanes):
    source = parent / "run00001/demo-source"
    run = source.parent
    config, materialize, generate = fixture.config, fixture.materialize, ScriptedChatModel._generate
    spans = []
    mutex = threading.Lock()

    def settings(*args, **kwargs):
        cfg = config(*args, **kwargs)
        return cfg.model_copy(update={"execution": cfg.execution.model_copy(update={"max_parallel_steps": lanes})})

    def tree(*args, **kwargs):
        materialize(*args, **kwargs)
        for i in range(files):
            folder = source / "data" / f"part-{i // 100:03}"
            if i % 100 == 0:
                folder.mkdir(parents=True)
            (folder / f"row-{i}.txt").write_bytes(hashlib.sha256(str(i).encode()).hexdigest().encode() * 32)

    def reply(model, *args, **kwargs):
        if model.role != "implementer":
            return generate(model, *args, **kwargs)
        begin = time.monotonic()
        if delay:
            time.sleep(delay / 1000)
        result = generate(model, *args, **kwargs)
        with mutex:
            spans.append((begin, time.monotonic()))
        return result

    with (patch.object(fixture, "config", settings), patch.object(fixture, "materialize", tree),
          patch.object(ScriptedChatModel, "_generate", reply)):
        start = time.monotonic()
        plan = fixture.run_demo(parent, run_id=run.name, scenario="parallel", sandbox=sandbox, delivery="apply")
        ready = time.monotonic()
        delivery = approve(run, plan, "plan", sandbox)
        offered = time.monotonic()
        final = approve(run, delivery, "delivery", sandbox)
        done = time.monotonic()
    assert final.status == "succeeded" and final.delivery["applied"] is True, final.status
    assert final.progress["steps_done"] == 2 and len(spans) == 2 and final.usage["calls"] == 5
    rows = [json.loads(line) for line in (run / "events.jsonl").read_text().splitlines()]
    names = [row["type"] for row in rows]
    assert names.count("run_finished") == 1 and names.count("gate_decided") == 2
    assert names.count("wave_started") == names.count("wave_merged") == int(lanes == 2)
    if lanes == 2:
        assert names.count("lane_finished") == 2
        after = rows[names.index("wave_merged") + 1:]
        assert any(row["type"] == "check_finished" and "lane" not in row["data"] for row in after)
    overlap = max(0, min(stop for _, stop in spans) - max(begin for begin, _ in spans))
    if lanes == 1:
        assert not overlap
    # Extra inputs outside the demo's own unit checks. Execute only the known scripted source.
    check = ("import runpy; add=runpy.run_path('calculator.py')['add']; "
             "mul=runpy.run_path('multiplier.py')['multiply']; "
             "assert all(add(i,j)==i+j and mul(i,j)==i*j for i in range(-10,11) for j in range(-10,11))")
    subprocess.run([sys.executable, "-IB", "-c", check], cwd=source, check=True, timeout=10)
    outputs = [hashlib.sha256((source / name).read_bytes()).hexdigest() for name in ("calculator.py", "multiplier.py")]
    return {"lanes": lanes, "setup_ms": (ready - start) * 1000, "work_ms": (offered - ready) * 1000,
            "apply_ms": (done - offered) * 1000, "total_ms": (done - start) * 1000, "overlap_ms": overlap * 1000,
            "patch": final.delivery["diff_sha256"], "outputs": outputs, "calls": final.usage["calls"],
            "checks": names.count("check_finished"), "checkpoint_bytes": (run / "checkpoints.sqlite").stat().st_size}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--files", type=int, nargs="+", default=[0, 500])
    parser.add_argument("--delay-ms", type=int, nargs="+", default=[0, 250, 1000])
    parser.add_argument("--samples", type=int, default=5)
    parser.add_argument("--sandbox", choices=("host", "scranton"), default="scranton")
    args = parser.parse_args()
    assert 0 < args.samples <= 100 and all(0 <= n <= 20000 for n in args.files + args.delay_ms)
    if args.sandbox == "scranton" and sys.platform == "darwin":
        node = shutil.which("node")
        assert node, "The native macOS adapter needs Node"
        os.environ.setdefault("SCRANTON_PIPELINE_NATIVE_COMMAND", json.dumps([
            str(Path(node).resolve()), str(Path("tools/pipeline-sandbox.js").resolve())]))
    scratch = Path(".scratch/pipeline/lanes").resolve()
    scratch.mkdir(parents=True, exist_ok=True)
    for count in args.files:
        for delay in args.delay_ms:
            rows = []
            for i in range(args.samples + 1):
                for lanes in ((1, 2) if i % 2 == 0 else (2, 1)):
                    with tempfile.TemporaryDirectory(dir=scratch) as root:
                        row = trial(Path(root), args.sandbox, count, delay, lanes)
                        if i:
                            rows.append(row)
            for key in ("patch", "outputs", "calls"):
                assert all(row[key] == rows[0][key] for row in rows)
            summary = {}
            for lanes in (1, 2):
                group = [row for row in rows if row["lanes"] == lanes]
                summary[lanes] = {k: round(statistics.median(r[k] for r in group), 2)
                                  for k in ("setup_ms", "work_ms", "apply_ms", "total_ms", "overlap_ms", "checks", "checkpoint_bytes")}
            print(json.dumps({"files": count, "delay_ms": delay, "sandbox": args.sandbox, "samples": args.samples,
                              "medians": summary, "rows": rows}), flush=True)


if __name__ == "__main__":
    main()

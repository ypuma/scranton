"""Compare Pipeline grounding append paths against the same indexed evidence.
The normal graph defaults to 40 calls and caps at 200. Larger direct workloads
are stress tests of the journal only. Run using the engine virtualenv.
"""
import argparse
import hashlib
import json
import math
import os
import statistics
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch


def fixture(calls, new):
    all_items = []
    for i in range(calls * new + 20):
        all_items.append({"id": f"E-{i:010x}", "kind": "context", "path": f"src/mod-{i}.py",
                          "start_line": 1, "end_line": 150, "query": "", "check_id": "", "stage": "",
                          "commit": hashlib.sha256(str(i).encode()).hexdigest()[:40],
                          "sha256": hashlib.sha256(f"text {i}".encode()).hexdigest(),
                          "bytes": 1300, "truncated": False, "ok": True})
    batches = [all_items[i * new:i * new + 20] for i in range(calls)]
    traces = [{"type": "output", "role": "implementer", "scope": f"step:{i}",
               "shown": [item["id"] for item in batch], "cited": [batch[0]["id"]],
               "violations": [], "accepted": True} for i, batch in enumerate(batches)]
    return batches, traces, {item["id"]: item for batch in batches for item in batch}


def run(root, workers, data):
    from scranton_pipeline import grounding

    batches, traces, items = data
    journal = getattr(grounding, "GroundingJournal", None)
    writer = journal(root) if journal else None
    timings, flush = [], os.fsync
    count, gate = 0, threading.Lock()

    def sync(fd):
        nonlocal count
        with gate:
            count += 1
        flush(fd)

    def visit(i):
        start = time.perf_counter_ns()
        if writer:
            writer.register(batches[i])
            seq = writer.append_trace(traces[i])
        else:
            grounding.register(root, batches[i])
            seq = grounding.append_trace(root, traces[i])
        with gate:
            timings.append((time.perf_counter_ns() - start) / 1e6)
        return seq

    with patch.object(os, "fsync", sync), ThreadPoolExecutor(max_workers=workers) as pool:
        start = time.perf_counter_ns()
        seqs = list(pool.map(visit, range(len(batches))))
        elapsed = (time.perf_counter_ns() - start) / 1e6
    evidence = [json.loads(row) for row in (root / "evidence.jsonl").read_bytes().splitlines()]
    history = [json.loads(row) for row in (root / "grounding.jsonl").read_bytes().splitlines()]
    assert len(evidence) == len(items) and {e["id"]: e for e in evidence} == items
    assert len(history) == len(traces) and sorted(seqs) == list(range(1, len(traces) + 1))
    assert all(history[seq - 1] == {"seq": seq, **trace} for seq, trace in zip(seqs, traces, strict=True))
    return {"ms": round(elapsed, 2), "sync": count, "p95": round(sorted(timings)[math.ceil(len(timings) * 0.95) - 1], 3)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=Path("engine/src"))
    parser.add_argument("--case", action="append", help="calls,threads,newPerCall (1..20)")
    parser.add_argument("--samples", type=int, default=3)
    args = parser.parse_args()
    if not (args.source / "scranton_pipeline/grounding.py").is_file() or args.samples < 1:
        parser.error("Provide a Pipeline source directory and a positive sample count.")
    sys.path.insert(0, str(args.source.resolve()))
    parent = Path(".scratch/pipeline")
    parent.mkdir(parents=True, exist_ok=True)
    results = {}
    for case in args.case or ["30,1,4", "40,4,4", "200,4,4", "200,8,20", "300,1,20"]:
        calls, workers, new = map(int, case.split(","))
        if min(calls, workers, new) < 1 or new > 20:
            parser.error("Invalid workload.")
        data = fixture(calls, new)
        samples = []
        for _ in range(args.samples):
            with tempfile.TemporaryDirectory(prefix="grounding-bench-", dir=parent) as tmp:
                samples.append(run(Path(tmp), workers, data))
        summary = {k: statistics.median(s[k] for s in samples) for k in samples[0]}
        print(case, summary, file=sys.stderr, flush=True)
        results[case] = {"median": summary, "samples": samples}
    print(json.dumps(results))


if __name__ == "__main__":
    main()

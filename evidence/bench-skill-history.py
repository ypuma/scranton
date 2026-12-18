"""Measure Skills journal tail and full reads with and without a concurrent writer.

Run with a Pipeline virtualenv. Each writer commits three rows together. The
index in every row makes a partial batch or a missing/duplicate row observable.
I/O is measured on a separate untimed read, excluding lock and metadata calls.
"""
import argparse
import json
import math
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from unittest.mock import patch


def writer(root, count):
    from scranton_pipeline.skills import store

    deadline = time.monotonic() + 120
    index = count

    def update(lib):
        lib.settings.mode = "observe" if lib.settings.mode == "auto" else "auto"
        return [{"action": "configure", "index": index + n} for n in range(3)]

    while not (root / "stop").exists() and time.monotonic() < deadline:
        store.mutate(root, update, by="human", action="configure")
        index += 3
        if index == count + 3:
            (root / "ready").touch()
        time.sleep(0.002)


def read_bytes(root, read):
    original = Path.open
    total = 0

    class Measured:
        def __init__(self, stream):
            self.stream = stream

        def __getattr__(self, name):
            return getattr(self.stream, name)

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return self.stream.__exit__(*exc)

        def read(self, *args):
            nonlocal total
            result = self.stream.read(*args)
            total += len(result)
            return result

        def __iter__(self):
            nonlocal total
            for line in self.stream:
                total += len(line)
                yield line

    def measure(path, *args, **kwargs):
        stream = original(path, *args, **kwargs)
        return Measured(stream) if path == root / "journal.jsonl" else stream

    with patch.object(Path, "open", measure):
        read()
    return total


def time_reads(root, n, limit, times, active):
    from scranton_pipeline.errors import EngineError
    from scranton_pipeline.skills import store

    def read():
        return store.journal(root, limit)

    def valid(rows):
        if not rows:
            return False
        end = rows[-1]["index"] + 1
        start = end - limit if limit else 0
        return (end >= n and (end - n) % 3 == 0 and len(rows) == end - start
                and all(r["index"] == i for i, r in enumerate(rows, start)))

    latency, failures, partial, retries = [], 0, 0, 0
    history = getattr(store, "history", None)
    fetch = getattr(history, "_pending", None)
    calls = 0

    def count(*args):
        nonlocal calls
        calls += 1
        return fetch(*args)

    if fetch:
        history._pending = count
    try:
        for i in range(times):
            if active and limit:
                time.sleep(0.001)
            calls = 0
            start = time.perf_counter_ns()
            try:
                rows = read()
            except EngineError as exc:
                if exc.code != "skill_history_busy":
                    raise
                failures += 1
                rows = None
            latency.append((time.perf_counter_ns() - start) / 1e6)
            retries += max(0, calls - 1)
            if rows is not None and not valid(rows):
                partial += 1
    finally:
        if fetch:
            history._pending = fetch
    return {"limit": limit, "active": active, "samples": times, "failures": failures,
            "incomplete": partial, "retries": retries, "p50": round(statistics.median(latency), 4),
            "p95": round(sorted(latency)[math.ceil(len(latency) * 0.95) - 1], 4),
            "idleJournalBytes": None if active else read_bytes(root, read)}


def measure(root, n, args):
    from scranton_pipeline.skills import store

    store.configure(root, "observe")
    with (root / "journal.jsonl").open("wb") as stream:
        for i in range(n):
            line = {"ts": "2026-01-02T03:04:05.123456+00:00", "revision": 1, "by": "learner",
                    "action": "learn_skipped", "reason": "no proposal", "index": i}
            stream.write((json.dumps(line, separators=(",", ":")) + "\n").encode())
    reports = []

    def sample(active):
        for limit, times in ((20, args.tail), (None, args.full)):
            report = time_reads(root, n, limit, times, active)
            reports.append(report)
            print(n, report, file=sys.stderr, flush=True)

    sample(False)
    command = [sys.executable, "-B", __file__, "--source", args.source, "--writer", root, str(n)]
    with subprocess.Popen(command, stdin=subprocess.DEVNULL) as child:
        try:
            deadline = time.monotonic() + 10
            while not (root / "ready").exists():
                if child.poll() is not None or time.monotonic() > deadline:
                    raise RuntimeError("writer did not start")
                time.sleep(0.01)
            sample(True)
            if child.poll() is not None:
                raise RuntimeError("writer quit early")
        finally:
            (root / "stop").touch()
            if child.wait(timeout=10) != 0:
                raise RuntimeError("writer failed")
    return {"rows": n, "commits": store.load(root).revision - 1, "samples": reports}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=Path("engine/src"))
    parser.add_argument("--sizes", nargs="+", type=int, default=[1000, 100000])
    parser.add_argument("--tail", type=int, default=31)
    parser.add_argument("--full", type=int, default=7)
    parser.add_argument("--writer", nargs=2, help=argparse.SUPPRESS)
    args = parser.parse_args()
    args.source = args.source.resolve()
    if not (args.source / "scranton_pipeline/skills/store.py").exists():
        parser.error("Provide a Pipeline source directory.")
    sys.path.insert(0, str(args.source))
    parent = Path(".scratch/pipeline").resolve()
    if args.writer:
        root = Path(args.writer[0]).resolve()
        if root.parent != parent or not root.name.startswith("skills-bench-"):
            parser.error("Use a benchmark directory.")
        writer(root, int(args.writer[1]))
        return
    if min(args.sizes) < 20 or min(args.tail, args.full) < 1:
        parser.error("Use at least 20 rows and 1 sample.")
    parent.mkdir(parents=True, exist_ok=True)
    results = []
    for n in args.sizes:
        with tempfile.TemporaryDirectory(prefix="skills-bench-", dir=parent) as tmp:
            results.append(measure(Path(tmp), n, args))
    print(json.dumps(results))


if __name__ == "__main__":
    main()

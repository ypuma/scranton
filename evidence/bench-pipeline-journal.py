"""Profile the real locked Python writers on disposable Pipeline files."""
import argparse
import hashlib
import json
import statistics
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from scranton_pipeline.observability import EventLog, UsageLedger
from scranton_pipeline.tools.secrets import Redactor


def calls(run: Path, count: int, workers: int, *, live: bool = False):
    ledger = UsageLedger(run / "usage.jsonl")
    events = EventLog(run / "events.jsonl", "fixture1", Redactor())

    def work(i):
        slot, _, _ = ledger.reserve(role="implementer", model="fixture", scope=f"step:{i}",
                                    input_tokens=1000, output_tokens=200, max_calls=count, max_tokens=10_000_000,
                                    check_wait=lambda: None)
        if live:
            time.sleep(0.003 * (i % 3))
        usage = dict(input_tokens=123, output_tokens=7, cached_input_tokens=80, ok=True, duration_s=0.1)
        ledger.finish(slot, **usage)
        if live:
            time.sleep(0.002)
        events.emit("llm_call", role="implementer", model="fixture", budget_tokens=50, max_llm_calls=count,
                    max_total_tokens=10_000_000, lane=str(i % workers), **usage)
        ledger.snapshot()

    start = time.perf_counter(), time.process_time()
    with ThreadPoolExecutor(max_workers=workers) as pool:
        list(pool.map(work, range(count)))
    timing = [1000 * (now - old) for old, now in zip(start, (time.perf_counter(), time.process_time()), strict=True)]
    restored = UsageLedger(ledger.path)
    rows = restored.snapshot()
    assert len(rows) == count and not any(r["reserved"] for r in rows)
    assert sum(restored.charge(r) for r in rows) == count * 50
    assert [json.loads(row)["seq"] for row in events.path.read_bytes().splitlines()] == list(range(1, count + 1))
    return {"wall_ms": timing[0], "cpu_ms": timing[1], "bytes": ledger.path.stat().st_size,
            "digest": hashlib.sha256(json.dumps(sorted(rows, key=lambda x: x["scope"]), sort_keys=True).encode()).hexdigest()}


def recover(root, n=100000):
    path = root / "resume.jsonl"
    with path.open("wb") as stream:
        for i in range(1, n + 1):
            stream.write(b'{"seq":' + str(i).encode() + b',"type":"warning","data":{"text":"' + b"x" * 320 + b'"}}\n')
    start = time.perf_counter()
    assert EventLog(path, "fixture1", Redactor()).emit("run_resumed") == n + 1
    took = (time.perf_counter() - start) * 1000
    return {"events": n, "ms": took, "bytes": path.stat().st_size}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--samples", type=int, default=7)
    parser.add_argument("--live", type=Path)
    args = parser.parse_args()
    base = Path(__file__).resolve().parents[1] / ".scratch/pipeline"
    base.mkdir(exist_ok=True, parents=True)
    if args.live:
        run = args.live.resolve()
        assert run.is_relative_to(base.resolve()) and run.name == "fixture1"
        run.mkdir(exist_ok=False, parents=True)
        (run / "status.json").write_text(json.dumps({"schema": 1, "run_id": run.name, "status": "suspended"}))
        print(json.dumps(calls(run, 200, 4, live=True)))
        return
    assert 0 < args.samples <= 100
    with tempfile.TemporaryDirectory(dir=base) as folder:
        root = Path(folder)
        results = []
        for n in (40, 200):
            for workers in (1, 4):
                rows = [calls(root / f"{n}-{workers}-{trial}", n, workers) for trial in range(args.samples)]
                assert len({r["digest"] for r in rows}) == 1
                results.append(dict(calls=n, lanes=workers, digest=rows[0]["digest"], samples=rows,
                                    median_ms=statistics.median(r["wall_ms"] for r in rows),
                                    cpu_ms=statistics.median(r["cpu_ms"] for r in rows)))
        print(json.dumps({"writes": results, "recovery": recover(root)}, indent=2))


if __name__ == "__main__":
    main()

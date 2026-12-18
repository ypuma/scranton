"""Compare full probe cost for correctly demonstrated changes under the same test.

Run from the checkout with the engine test Python, supplying two or more paths
to import roots. Pass --lanes first to measure private step preparation instead.
All files and private Git state stay in .scratch/pipeline.
"""
import ctypes
import json
import math
import os
import resource
import statistics
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


def disk_writes():
    if sys.platform != "darwin":
        return None
    # Darwin rusage_info_v2 from sys/resource.h, process only.
    row = (ctypes.c_uint64 * 20)()
    result = ctypes.CDLL(None).proc_pid_rusage(os.getpid(), 2, ctypes.byref(row))
    return row[19] if result == 0 else None


def lane_sample(deps, head, *, trace):
    from scranton_pipeline.nodes import parallel

    source = deps.workspace
    state = {"lane": {"wave": 1, "slot": 0, "step_id": "benchmark", "source_workspace": str(source),
                      "source_git_dir": str(deps.repo().git_dir)}, "workspace": {"head_commit": head}}
    width = int(os.environ.get("LANE_COUNT", 2))
    assert 1 <= width <= 4
    state["wave"] = {"number": 1, "indices": list(range(width))}
    states = [{**state, "lane": {**state["lane"], "slot": i, "step_id": str(i)}} for i in range(width)]
    lanes = [parallel.lane_dependencies(s, deps) for s in states]
    count = 0
    scan = os.scandir

    def counted(path):
        nonlocal count
        if not isinstance(path, int) and Path(path) == source:
            count += 1
        return scan(path)

    if trace:
        os.scandir = counted
    try:
        start, cpu = time.perf_counter(), time.process_time()
        with ThreadPoolExecutor(max_workers=width) as executor:
            results = list(executor.map(parallel.lane_prepare, states, lanes))
        wall, cpu = time.perf_counter() - start, time.process_time() - cpu
    finally:
        os.scandir = scan
    assert deps.repo().head() == head
    expected = deps.repo()._run(["rev-parse", "HEAD^{tree}"])
    shared = source / "generated"
    for lane, result in zip(lanes, results, strict=True):
        assert lane.repo().head() == result["workspace"]["head_commit"]
        assert lane.repo()._run(["rev-parse", "HEAD^{tree}"]) == expected
        for file in shared.rglob("*"):
            if file.is_file():
                copy = lane.workspace / file.relative_to(source)
                assert not copy.samefile(file) and copy.stat().st_size == file.stat().st_size
    start, clean_cpu = time.perf_counter(), time.process_time()
    parallel.cleanup_lanes({"wave": {"number": 1, "indices": list(range(width))}}, deps)
    cleanup, clean_cpu = time.perf_counter() - start, time.process_time() - clean_cpu
    assert all(not lane.workspace.exists() and not lane.git_dir.exists() for lane in lanes)
    return {"lanes": width, "scans": count} if trace else {"ms": wall * 1000, "cpu_ms": cpu * 1000, "cleanup_ms": cleanup * 1000,
                                                                  "cleanup_cpu_ms": clean_cpu * 1000}


def sample(record):
    from scranton_pipeline.demo.fixture import config
    from scranton_pipeline.nodes.common import Dependencies
    from scranton_pipeline.nodes.grounding import probe
    from scranton_pipeline.observability import EventLog, UsageLedger
    from scranton_pipeline.tools.process import StopSignal
    from scranton_pipeline.tools.secrets import Redactor

    base, head, directory, lanes, trace = record
    run = Path(directory)
    source = run / "main"
    cfg = config(run, sandbox="host")
    cfg = cfg.model_copy(update={"checks": [cfg.checks[0].model_copy(update={
        "argv": [sys.executable, "-B", "test_main.py"]})]})
    deps = Dependencies(cfg, run, source, None, UsageLedger(run / "usage.jsonl"),
                        EventLog(run / "events.jsonl", "probe001", Redactor()),
                        StopSignal(run / "cancel"), Redactor(), trust_host=True)
    if lanes:
        return lane_sample(deps, head, trace=trace)
    state = {"workspace": {"base_commit": base, "head_commit": head}}
    criterion = {"state": "met_not_demonstrated", "id": "c", "checks": ["unit"]}
    writes = disk_writes()
    start, cpu = time.perf_counter(), time.process_time()
    result = probe(state, deps, [criterion])
    wall, cpu = time.perf_counter() - start, time.process_time() - cpu
    writes = disk_writes() - writes if writes is not None else None
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * (1 if sys.platform == "darwin" else 1024)
    assert result["status"] == "demonstrated" and criterion["by"] == "probe", result
    for name, value in (("control", "42"), ("restored", "41")):
        log = run / "artifacts/logs" / f"probe-{name}-unit.log"
        assert log.read_text().startswith("observed " + value), log.read_text()[:100]
    assert not (run / "main-probe").exists() and not (run / "probe-git").exists()
    assert deps.repo().head() == head
    row = {"ms": wall * 1000, "cpu_ms": cpu * 1000, "rss_mib": peak / 1048576}
    if writes is not None:
        row["write_mib"] = writes / 1048576
    return row


def fixture(directory, kind, lanes):
    from scranton_pipeline.tools.git import WorkspaceRepo

    source = directory / "main"
    repo = WorkspaceRepo.init(source, directory / "git")
    (source / "answer.py").write_text("answer = 41\n")
    (source / ".gitignore").write_text("generated/\n")
    if lanes:
        for i in range(64):
            (source / f"module{i}.py").write_text(f"value = {i}\n")
    base = repo.commit_all("before")
    (source / "answer.py").write_text("answer = 42\n")
    (source / "test_main.py").write_text("from answer import answer\nprint('observed', answer)\nassert answer == 42\n")
    head = repo.commit_all("change")
    data = source / "generated"
    data.mkdir()
    if kind == "small-files":
        for i in range(5000):
            folder = data / str(i // 500)
            folder.mkdir(exist_ok=True)
            (folder / f"{i}.txt").write_bytes(b"x" * 512)
    elif kind == "large-file":
        with (data / "file.bin").open("wb") as stream:
            for i in range(192):
                stream.write(bytes([i]) * 1048576)
    return [base, head, str(directory)]


def main(roots):
    lanes = roots[0] == "--lanes"
    if lanes:
        roots = roots[1:]
    count = int(os.environ.get("PROBE_SAMPLES", 7))
    scratch = Path(".scratch/pipeline").resolve()
    scratch.mkdir(parents=True, exist_ok=True)
    scores = []
    assert len(roots) == len(set(roots)) and len(roots) >= 2
    for kind in os.environ.get("BENCH_CASES", "tiny,large-file,small-files").split(","):
        assert kind in ("tiny", "large-file", "small-files")
        with tempfile.TemporaryDirectory(dir=scratch) as root:
            record = fixture(Path(root), kind, lanes)
            records = {tree: [] for tree in roots}
            warmup = {}
            for repeat in range(-1, count):
                order = roots[repeat % len(roots):] + roots[:repeat % len(roots)]
                for tree in order:
                    path = Path(tree).resolve()
                    assert (path / "scranton_pipeline/nodes/grounding.py").is_file()
                    env = {**os.environ, "PYTHONPATH": str(path), "HOME": root, "USERPROFILE": root}
                    data = subprocess.check_output([sys.executable, __file__, "--sample", json.dumps([*record, lanes, repeat < 0])], env=env)
                    if repeat < 0:
                        warmup[tree] = json.loads(data)
                    else:
                        records[tree].append(json.loads(data))
            for tree, values in records.items():
                scores.append({"name": tree, "kind": kind, "n": count, **(warmup[tree] if lanes else {}),
                               **{k: round(statistics.median(r[k] for r in values), 3) for k in values[0]},
                               "p95_ms": round(sorted(r["ms"] for r in values)[math.ceil(.95 * count) - 1], 3)})
    print(json.dumps(scores, indent=2))


if __name__ == "__main__":
    if sys.argv[1] == "--sample":
        print(json.dumps(sample(json.loads(sys.argv[2]))))
    else:
        main(sys.argv[1:])

"""Paired source delivery on fresh scratch folders, same sizes and actions.

The byte count is file payload at fsync, not physical storage writes.
Run from the checkout with paths to one or more Python import roots.
"""
import hashlib
import json
import math
import os
import statistics
import subprocess
import sys
import tempfile
import time
import tracemalloc
from pathlib import Path
from types import SimpleNamespace


def trial(size, count, root):
    from scranton_pipeline.tools.fs import PathPolicy
    from scranton_pipeline.tools.patches import apply_to_source
    source, work = root / "s", root / "w"
    source.mkdir()
    work.mkdir()
    initial, final = b"v" * size, b"d" * size
    changes = [("MMAD"[i % 4], f"mod-{i // 10}/unit-{i}.txt") for i in range(count)]
    manifest = {}
    for op, rel in changes:
        if op != "A":
            (source / rel).parent.mkdir(exist_ok=True)
            (source / rel).write_bytes(initial)
            manifest[rel] = {"sha256": hashlib.sha256(initial).hexdigest(), "size": size}
        if op != "D":
            (work / rel).parent.mkdir(exist_ok=True)
            (work / rel).write_bytes(final)
    args = {"source": source, "workspace": work, "changes": changes, "manifest": manifest,
            "backup_dir": root / "backups", "journal_path": root / "apply-journal.json", "policy": PathPolicy(source, (), ())}
    sync = os.fsync
    synced, payload = 0, 0
    extents = {}

    def record(fd):
        nonlocal synced, payload
        info = os.fstat(fd)
        synced += 1
        # The append-only intent list can be flushed many times.
        payload += info.st_size - extents.get(info.st_ino, 0)
        extents[info.st_ino] = info.st_size
        return sync(fd)

    os.fsync = record
    try:
        begin = time.perf_counter_ns()
        outcome = apply_to_source(**args)
        duration = (time.perf_counter_ns() - begin) / 1e6
    finally:
        os.fsync = sync
    start = time.perf_counter_ns()
    repeated = apply_to_source(**args)
    replay = (time.perf_counter_ns() - start) / 1e6
    assert repeated == outcome and len(outcome.applied) == count
    for op, rel in changes:
        if op == "D":
            assert not (source / rel).exists()
        else:
            assert (source / rel).read_bytes() == final
    assert not list(source.rglob(".pipeline-*"))
    return {"apply_ms": duration, "replay_ms": replay, "fsyncs": synced, "journal_payload": payload - sum(
        size * (2 if op == "M" else 1) for op, _ in changes)}


def approved(size, count, root, unchanged, trace):
    """Time the node after approval, including real Git reads and the writer lock."""
    from scranton_pipeline.demo.fixture import config
    from scranton_pipeline.nodes.workflow import apply_to_source, diff_info
    from scranton_pipeline.tools.fs import PathPolicy
    from scranton_pipeline.tools.git import WorkspaceRepo

    source, work = root / "source", root / "work"
    source.mkdir()
    run = root / "run"
    (run / "delivery").mkdir(parents=True)
    repo = WorkspaceRepo.init(work, run / "git")
    deps = SimpleNamespace(run_dir=run, workspace=work, repo=lambda: repo, cfg=config(run, sandbox="host"),
                           policy=lambda: PathPolicy(work, (), ()), stop=SimpleNamespace(cancel_requested=lambda: False))
    for i in range(unchanged):
        path = work / f"pkg{i // 100}" / f"f{i}.txt"
        path.parent.mkdir(exist_ok=True)
        path.write_text(str(i))
    manifest = {}
    body = (b"unchanged content\n" * (size // 18 + 1))[:size - 12]
    for i in range(count):
        rel = f"item-{i}.txt"
        data = (f"old-{i:07}\n").encode() + body
        for directory in (source, work):
            (directory / rel).write_bytes(data)
        manifest[rel] = {"size": len(data), "sha256": hashlib.sha256(data).hexdigest()}
    path = run / "manifest.json"
    path.write_text(json.dumps(manifest))
    base = repo.commit_all("before")
    for i in range(count):
        (work / f"item-{i}.txt").write_bytes((f"new-{i:07}\n").encode() + body)
    head = repo.commit_all("after")
    state = {"source_dir": str(source), "delivery_manifest": manifest,
             "workspace": {"base_commit": base, "head_commit": head, "manifest_path": str(path)}}
    begin = time.perf_counter_ns()
    patch, files = diff_info(state, deps)
    summary = (time.perf_counter_ns() - begin) / 1e6
    diff = run / "delivery/candidate.diff"
    diff.write_bytes(patch.encode())
    state["delivery"] = {"diff_path": str(diff), "diff_sha256": hashlib.sha256(diff.read_bytes()).hexdigest(),
                         "files": files, "applied": False, "conflicts": []}
    assert len(files) == count and all(row["added"] == row["removed"] == 1 for row in files)
    if trace:
        tracemalloc.start()
    begin = time.perf_counter_ns()
    result = apply_to_source(state, deps)
    duration = (time.perf_counter_ns() - begin) / 1e6
    peak = tracemalloc.get_traced_memory()[1]
    if trace:
        tracemalloc.stop()
    begin = time.perf_counter_ns()
    again = apply_to_source(state, deps)
    replay = (time.perf_counter_ns() - begin) / 1e6
    assert result == again and result["delivery"]["applied"]
    for i in range(count):
        assert (source / f"item-{i}.txt").read_bytes() == (f"new-{i:07}\n").encode() + body
    return {"apply_ms": duration, "replay_ms": replay, "summary_ms": summary, "peak": peak}


def main():
    if len(sys.argv) == 1:
        for line in sys.stdin:
            mode, size, count, folder, extra, trace = json.loads(line)
            if mode:
                row = approved(size, count, Path(folder), extra, trace)
            else:
                row = trial(size, count, Path(folder))
            print(json.dumps(row), flush=True)
        return
    root = Path(".scratch/pipeline")
    root.mkdir(exist_ok=True, parents=True)
    samples = int(os.getenv("DELIVERY_SAMPLES", "9"))
    mode = "--approved" in sys.argv
    sources = [Path(p).resolve() for p in sys.argv[1:] if p != "--approved"]
    if not sources or samples < 1:
        raise SystemExit("Pass at least one source tree and use a positive sample count")
    children = [subprocess.Popen([sys.executable, __file__], env={**os.environ, "PYTHONPATH": str(source)},
                                 text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE) for source in sources]
    try:
        cases = [(1, 512, 0), (25, 512, 0), (100, 512, 0), (1000, 512, 0), (25, 1000000, 0)]
        if mode:
            cases = [(1, 512, 0), (1, 512, 5000), (1, 1000000, 0), (25, 1000000, 0), (100, 1000000, 0)]
        for count, size, extra in cases:
            times = [[] for _ in sources]
            peaks = [0 for _ in sources]
            for i in range(samples + 1):
                for j in range(len(children)):
                    k = (j + i) % len(children)
                    process = children[k]
                    with tempfile.TemporaryDirectory(dir=root) as folder:
                        process.stdin.write(json.dumps([mode, size, count, str(Path(folder).resolve()), extra, not i]) + "\n")
                        process.stdin.flush()
                        row = json.loads(process.stdout.readline())
                    peaks[k] = max(peaks[k], row.pop("peak", 0))
                    if i:
                        times[k].append(row)
            for source, rows, peak in zip(sources, times, peaks, strict=True):
                values = {key: round(statistics.median(r[key] for r in rows), 3) for key in rows[0]}
                p95 = sorted(r["apply_ms"] for r in rows)[math.ceil(.95 * samples) - 1]
                print(json.dumps({"src": source.name, "count": count, "size": size, "samples": samples,
                                  "median": values, "p95_ms": round(p95, 3),
                                  **({"unchanged": extra, "peak_traced_bytes": peak} if mode else {})}), flush=True)
    finally:
        for process in children:
            process.stdin.close()
            process.wait()


if __name__ == "__main__":
    main()

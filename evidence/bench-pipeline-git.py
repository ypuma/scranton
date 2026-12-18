"""Alternate two source trees on 200 Git calls and ten byte-verified 7.5 MiB diffs.

Run with the engine venv from the repository root, passing two Python import
roots that contain scranton_pipeline/. Never reads a real project or profile.
"""
import hashlib
import json
import os
import resource
import statistics
import subprocess
import sys
import tempfile
import time
import tracemalloc
from pathlib import Path


def sample(work, before, head):
    from scranton_pipeline.tools.git import WorkspaceRepo

    repo = WorkspaceRepo(Path(work))
    assert repo.head() == head
    values = []
    for _ in range(20):
        start = time.perf_counter()
        actual = repo.head()
        values.append(1000 * (time.perf_counter() - start))
        assert actual == head
    tracemalloc.start()
    start, cpu = time.perf_counter(), time.process_time()
    # Use identical Git arguments even across versions with different
    # choices of abbreviated vs full object IDs in the human-facing diff.
    diff = repo._run(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames",
                      "--full-index", "--text", before, head, "--"])
    elapsed, cost = time.perf_counter() - start, time.process_time() - cpu
    peak = tracemalloc.get_traced_memory()[1]
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * (1 if sys.platform == "darwin" else 1024)
    assert diff.startswith("diff --git a/test.txt b/test.txt\n")
    assert "-aaa" in diff and "+bbb" in diff and diff.endswith("bbb\n")
    return {"head": values, "bytes": len(diff), "sha": hashlib.sha256(diff.encode()).hexdigest(),
            "diff": elapsed * 1000, "cpu": cost * 1000, "peak": peak / 1048576, "rss": rss / 1048576}


def run(roots):
    from scranton_pipeline.tools.git import WorkspaceRepo

    scratch = Path(".scratch/pipeline").resolve()
    scratch.mkdir(parents=True, exist_ok=True)
    records = {tag: [] for tag in roots}
    assert len(records) == 2, "Pass distinct baseline and candidate import paths"
    with tempfile.TemporaryDirectory(dir=scratch) as root:
        work = Path(root) / "work"
        repo = WorkspaceRepo.init(work)
        commits = []
        for letter in ("a", "b"):
            (work / "test.txt").write_bytes((letter * 3932160 + "\n").encode())
            commits.append(repo.commit_all("fixture"))
        for cycle in range(10):
            for tree in roots[::(-1 if cycle % 2 else 1)]:
                target = Path(tree).resolve()
                assert (target / "scranton_pipeline/tools/git.py").is_file()
                env = {**os.environ, "PYTHONPATH": str(target), "HOME": root, "USERPROFILE": root}
                row = subprocess.check_output([sys.executable, __file__, "--sample", work, *commits], env=env)
                records[tree].append(json.loads(row))
    hashes = {(row["sha"], row["bytes"]) for group in records.values() for row in group}
    assert len(hashes) == 1
    summary = []
    for name, group in records.items():
        times = sorted(x for row in group for x in row["head"])
        assert len(times) == 200
        summary.append({"tree": name, "calls": len(times), "head_ms": statistics.median(times),
                        "p95_head_ms": times[189], "diffs": len(group), "diff_bytes": group[0]["bytes"],
                        "diff_ms": statistics.median(r["diff"] for r in group),
                        "cpu_ms": statistics.median(r["cpu"] for r in group),
                        "peak_allocated_mib": statistics.median(r["peak"] for r in group),
                        "rss_mib": statistics.median(r["rss"] for r in group)})
    return summary


if __name__ == "__main__":
    print(json.dumps(sample(*sys.argv[2:]) if sys.argv[1:2] == ["--sample"] else run(sys.argv[1:])))

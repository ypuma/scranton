"""Time fresh Python CLI processes, alternating two engine source trees.

Use the engine virtualenv. No registry, model, installer, or external project
is required. Each source argument contains a scranton_pipeline package.
"""

import argparse
import json
import math
import os
import re
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path


def run(source, command, folder):
    env = {**os.environ, "PYTHONPATH": str(source.resolve())}
    argv = [sys.executable, "-m", "scranton_pipeline", *command]
    measure = sys.platform == "darwin" and Path("/usr/bin/time").is_file()
    if measure:
        argv = ["/usr/bin/time", "-lp", *argv]
    start = time.perf_counter_ns()
    result = subprocess.run(argv, cwd=folder, env=env, capture_output=True, timeout=30, check=True)
    ms = (time.perf_counter_ns() - start) / 1e6
    mem = re.search(rb"(\d+) +maximum resident set size", result.stderr) if measure else None
    peak = int(mem[1]) / 2**20 if mem else None
    return json.loads(result.stdout), {"ms": round(ms, 3), "rssMiB": round(peak, 2) if peak else None}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--before", type=Path)
    parser.add_argument("--source", type=Path, default=Path("engine/src"))
    parser.add_argument("--samples", type=int, default=7)
    args = parser.parse_args()
    roots = {"current": args.source}
    if args.before:
        roots["before"] = args.before
    if args.samples < 1 or any(not (p / "scranton_pipeline/cli.py").is_file() for p in roots.values()):
        parser.error("Provide valid engine source folders and a positive sample count")
    base = Path(".scratch/pipeline").resolve()
    base.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory(dir=base) as tmp:
        folder = Path(tmp)
        source = folder / "source"
        library = folder / "library"
        source.mkdir()
        (source / "package.json").write_text('{"name":"example","scripts":{"test":"node --test"}}')
        (source / "example.js").write_text("export const answer = 42;")
        (source / "example.test.js").write_text("import './example.js';")
        commands = {
            "availability": ["version"],
            "status": ["skills", "status", "--library", str(library)],
            "journal": ["skills", "journal", "--library", str(library), "--limit", "20"],
            "detect": ["detect", "--source", str(source)],
        }
        for name, command in commands.items():
            first, warm = {}, {key: [] for key in roots}
            expected = None
            for i in range(args.samples + 1):
                for key in list(roots)[::1 if i % 2 else -1]:
                    payload, metric = run(roots[key], command, folder)
                    if expected is None:
                        expected = payload
                    assert expected == payload and payload.get("status") != "error", name
                    assert not library.exists(), "A read created the test library"
                    if i == 0:
                        first[key] = metric
                    else:
                        warm[key].append(metric)
            medians = {k: {m: round(statistics.median(x[m] for x in times), 3)
                           for m in times[0] if times[0][m] is not None}
                       for k, times in warm.items()}
            p95 = {k: sorted(x["ms"] for x in times)[math.ceil(.95 * args.samples) - 1] for k, times in warm.items()}
            print(json.dumps({"command": name, "samples": args.samples, "median": medians, "p95Ms": p95, "first": first,
                              "measurements": warm}), flush=True)


if __name__ == "__main__":
    main()

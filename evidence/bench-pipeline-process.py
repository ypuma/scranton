"""Measure the Pipeline's subprocess work locally, without an LLM or network."""
import argparse
import hashlib
import json
import math
import os
import statistics
import sys
import tempfile
import time
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path("."))
    parser.add_argument("--samples", type=int, default=31)
    args = parser.parse_args()
    if args.samples < 1:
        parser.error("--samples must be positive")
    sys.path.insert(0, str(args.root.resolve() / "engine/src"))
    from scranton_pipeline.tools.process import run_process, scrubbed_env

    base = Path(".scratch/pipeline").resolve()
    base.mkdir(exist_ok=True, parents=True)
    env = scrubbed_env(os.environ, ())
    rows = []
    with tempfile.TemporaryDirectory(dir=base, prefix="measure-process-") as directory:
        for name, argv in [
            ("empty", ["/usr/bin/true"]),
            ("small", ["/bin/echo", "ok"]),
            ("git", ["git", "--version"]),
            ("python", [sys.executable, "-c", "print('x'*8192)"]),
            ("bulk", [sys.executable, "-c", "print('x'*262144)"]),
        ]:
            if not Path(argv[0]).exists() and argv[0].startswith("/"):
                continue
            timings = []
            cpu = []
            hashes = set()
            for index in range(args.samples + 2):
                start, charged = time.perf_counter(), time.process_time()
                r = run_process(argv, cwd=Path(directory), env=env, timeout_s=10)
                elapsed, used = time.perf_counter() - start, time.process_time() - charged
                assert r.exit_code == 0 and not r.timed_out and not r.stopped
                hashes.add(hashlib.sha256(json.dumps([r.output_bytes, r.output_tail]).encode()).hexdigest())
                if index > 1:
                    timings.append(elapsed * 1000)
                    cpu.append(used * 1000)
            assert len(hashes) == 1
            rows.append(dict(name=name, checksum=hashes.pop(), p50_ms=statistics.median(timings),
                             p95_ms=sorted(timings)[math.ceil(len(timings) * 0.95) - 1],
                             host_cpu_ms=statistics.median(cpu), samples_ms=timings))
    print(json.dumps({"platform": sys.platform, "samples": args.samples, "rows": rows}, indent=2))


if __name__ == "__main__":
    main()

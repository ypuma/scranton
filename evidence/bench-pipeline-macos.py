"""Compare cached macOS policy with per-command generation on the same probes."""
import argparse
import hashlib
import json
import math
import os
import shutil
import statistics
import sys
import tempfile
import time
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--samples", type=int, default=51)
    args = parser.parse_args()
    node = shutil.which("node")
    if args.samples < 1 or sys.platform != "darwin" or not node:
        parser.error("Use a positive sample count on macOS with Node")
    root = Path(__file__).resolve().parents[1]
    sys.path.insert(0, str(root / "engine/src"))
    from scranton_pipeline.config import SandboxConfig
    from scranton_pipeline.tools.native_sandbox import BINDING, NativeSandbox, _mac_profiles
    from scranton_pipeline.tools.process import run_process, scrubbed_env

    base = root / ".scratch/pipeline"
    base.mkdir(exist_ok=True, parents=True)
    rows = []
    with tempfile.TemporaryDirectory(dir=base, prefix="measure-seatbelt-") as directory:
        folder = Path(directory)
        for key in ["HOME", "SCRANTON_CREDENTIALS_DIR", "PI_CODING_AGENT_DIR", "TMPDIR"]:
            (folder / key).mkdir()
            os.environ[key] = str(folder / key)
        os.environ[BINDING] = json.dumps([str(Path(node).resolve()), str(root / "tools/pipeline-sandbox.js")])
        work = folder / "work"
        cfg = SandboxConfig(windows_mode="strict")
        box = NativeSandbox(cfg, work, folder / "run")
        box.preflight()
        box.allocate()
        env = scrubbed_env(os.environ, ())
        (work / "input").write_text("ok")
        log = folder / "output"
        for name, argv in [("empty", ["/usr/bin/true"]), ("read", ["/bin/cat", "input"]),
                           ("shell", ["/bin/sh", "-ec", "test -r input && printf ok"])]:
            methods = ["per_call", "cached", "host_control"]
            hashes = set()
            timings = {kind: [] for kind in methods}
            misses = {kind: 0 for kind in methods}
            for i in range(-2, args.samples):
                # Rotate the order to distribute warmup and thermal effects.
                for method in methods[i % 3:] + methods[:i % 3]:
                    if method == "per_call":
                        _mac_profiles.cache_clear()
                    count = _mac_profiles.cache_info().misses
                    start = time.perf_counter()
                    if method == "host_control":
                        result = run_process(argv, cwd=work, env=env, timeout_s=10, log_path=log)
                    else:
                        result = NativeSandbox(cfg, work, box.control.parent).run(argv, timeout_s=10, log_path=log)
                    elapsed = (time.perf_counter() - start) * 1000
                    assert result.exit_code == 0 and not result.timed_out and not result.stopped
                    assert result.output_tail == ("" if name == "empty" else "ok")
                    hashes.add(hashlib.sha256(log.read_bytes()).hexdigest())
                    if i >= 0:
                        timings[method].append(elapsed)
                        misses[method] += _mac_profiles.cache_info().misses - count
            assert len(hashes) == 1
            assert misses == {"per_call": args.samples, "cached": 0, "host_control": 0}
            for method in methods:
                values = timings[method]
                rows.append(dict(name=name, method=method, checksum=next(iter(hashes)), renders=misses[method],
                                 p50_ms=statistics.median(values), p95_ms=sorted(values)[math.ceil(len(values) * 0.95) - 1],
                                 samples_ms=values))
    print(json.dumps({"platform": sys.platform, "samples": args.samples, "rows": rows}, indent=2))


if __name__ == "__main__":
    main()

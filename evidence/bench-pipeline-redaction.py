"""Compare synthetic labelled output and literal masking at both buffer edges."""
import importlib.util
import json
import statistics
import sys
import time
from pathlib import Path


def load(source: Path):
    spec = importlib.util.spec_from_file_location("candidate", source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def exposed(module):
    total = misses = 0
    payload = "X" * 19
    for line in [
        "password=" + payload, "Bearer " + payload, "https://u:" + payload + "@localhost",
        "Authorization: Basic " + payload, "sk-" + payload, 'token="' + payload + ', ' + payload + '"',
        "-----BEGIN PRIVATE KEY-----\n" + payload + "\n-----END PRIVATE KEY-----",
    ]:
        for i in range(len(line)):
            for j in range(i + 1, len(line) + 1):
                module._KNOWN.clear()
                redactor = module.Redactor([line[i:j]])
                for edge in [None, "start", "end"]:
                    total += 1
                    misses += "X" in redactor.redact(line, edge=edge)
    return {"cases": total, "exposed": misses}


if __name__ == "__main__":
    sources = [load(Path(arg).resolve()) for arg in sys.argv[1:]]
    if len(sources) < 2:
        raise SystemExit("Pass paths to previous and current tools/secrets.py")
    metrics = [exposed(source) for source in sources]
    print(json.dumps(metrics), flush=True)
    assert metrics[-1]["exposed"] == 0
    for source in sources:
        source._KNOWN.clear()
    readers = [source.Redactor(["synthetic-value", "fixture-key"]) for source in sources]
    for pattern, row in {
        "ordinary": "ok 127 tests in 0.21s module/feature/checks.py\n",
        "stack": "Run 09:11:35 mock ✓ file.js at 2:1, ok=True\n",
        "near": "09:11:35 tests/auth/login.py:7 job 13 token count = 4000\n",
        "labels": "ok 127 password=secret-value-here 15 tests\n",
        "literal": "ok 127 synthetic-value 15 tests\n",
    }.items():
        for size in [8192, 1024 * 1024]:
            text = row * (size // len(row))
            samples = 5 if size > 10000 else 21
            times = [[] for _ in readers]
            for i in range(samples + 1):
                first = None
                for j in range(len(readers)):
                    n = (i + j) % len(readers)
                    start = time.perf_counter()
                    output = readers[n].redact(text)
                    if i:
                        times[n].append((time.perf_counter() - start) * 1000)
                    if first is None:
                        first = output
                    assert output == first
            print(json.dumps({"pattern": pattern, "bytes": len(text), "samples": samples,
                              "medianMs": [round(statistics.median(t), 4) for t in times]}), flush=True)

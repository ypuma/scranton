"""Local Pipeline microbenchmarks. Select the implementation via PYTHONPATH."""
import argparse
import hashlib
import json
import statistics
import tempfile
import time
from pathlib import Path

from scranton_pipeline.agents.prompts import bounded
from scranton_pipeline.config import DEFAULT_PROTECTED, DEFAULT_WRITE_PROTECTED
from scranton_pipeline.demo.fixture import config
from scranton_pipeline.models import ContextRequest
from scranton_pipeline.observability import EventLog
from scranton_pipeline.tools.context import fulfil
from scranton_pipeline.tools.fs import PathPolicy
from scranton_pipeline.tools.secrets import Redactor


def measure(operation, count, *, expected=None):
    timings = []
    hashes = []
    for i in range(count + 1):
        start = time.perf_counter_ns()
        value = operation()
        timings.append((time.perf_counter_ns() - start) / 1e6)
        if expected is not None:
            assert value == expected + i
        hashes.append(hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest())
    if expected is None:
        assert len(set(hashes)) == 1
    return {"first_ms": timings[0], "median_ms": statistics.median(timings[1:]),
            "samples_ms": timings[1:], "digest": hashlib.sha256("".join(hashes).encode()).hexdigest()}


def run(root, count):
    cfg = config(root)
    policy = PathPolicy(root, DEFAULT_PROTECTED, DEFAULT_WRITE_PROTECTED)
    redactor = Redactor()
    results = {}
    common = ("def calculate(value):\n    return value * 7\n" * 20000)
    (root / "long.py").write_text(common)
    (root / "short.py").write_text("def calculate(value):\n    return value * 7\n")
    files = ["long.py", "short.py"]

    def tool(request):
        result, = fulfil([request], workspace=root, policy=policy, files=files,
                         redactor=redactor, limits=cfg.limits)
        return result.evidence_id, result.content, result.sha256, result.ok, result.truncated

    for name, request in (
        ("read_small", ContextRequest(kind="read", path="short.py")),
        ("read_tail", ContextRequest(kind="read", path="long.py", start_line=39700, end_line=39707)),
        ("search_dense", ContextRequest(kind="search", query="calculate")),
        ("search_absent", ContextRequest(kind="search", query="negative control")),
    ):
        results[name] = measure(lambda request=request: tool(request), count)

    for number in (100, 1000, 10000):
        path = root / f"events-{number}.jsonl"
        with path.open("wb") as stream:
            for seq in range(1, number + 1):
                stream.write((json.dumps({"seq": seq, "run_id": "benchmark", "type": "log",
                                         "data": {"text": "x" * 180}}) + "\n").encode())
        log = EventLog(path, "benchmark", redactor)
        results[f"log_{number}"] = measure(lambda log=log: log.emit("sample", stage="measured"), count,
                                            expected=number + 1)

    for size, limit in ((3, 200000), (120, 40000)):
        candidate = cfg.model_copy(update={"limits": cfg.limits.model_copy(update={"max_prompt_bytes": limit})})
        entries = [{"request": {"kind": "read", "path": f"file-{i}.py"}, "ok": True,
                    "evidence_id": f"E-{i:010x}", "content": "line\n" * 250} for i in range(size)]

        def make_prompt(entries=entries, candidate=candidate, limit=limit):
            prompt = bounded("implementer", {"task": "Repair", "context_rounds_left": 2}, entries, candidate)
            assert len((prompt.system + prompt.user).encode()) <= limit
            assert prompt.items and prompt.items[-1] == entries[-1]
            return prompt.shown, prompt.user

        results[f"prompt_{size}"] = measure(make_prompt, count)
    return results


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--samples", type=int, default=9)
    args = parser.parse_args()
    if not 3 <= args.samples <= 100:
        parser.error("Choose between 3 and 100 measured iterations")
    scratch = Path(__file__).resolve().parents[1] / ".scratch" / "pipeline"
    scratch.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=scratch, prefix="benchmark-") as directory:
        print(json.dumps(run(Path(directory), args.samples), indent=2))

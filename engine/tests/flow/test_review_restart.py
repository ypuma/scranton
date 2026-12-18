"""A real process exit at a page boundary must not repeat a paid, checkpointed page."""
import json
import os
import subprocess
import sys

import pytest

from scranton_pipeline.demo.fixture import REVIEW
from scranton_pipeline.observability import _rows

from .conftest import begin, cli, decision, script


def large_edit(case):
    case["cfg"]["limits"] = {"max_prompt_bytes": 16000, "max_review_rounds": 0}
    candidate = "def add(a, b):\n    return a + b\n" + "".join(
        f"# review section {i:04d} " + "x" * 40 + "\n" for i in range(410))
    script(case, "implementer", [{"kind": "edits", "summary": "Fix addition",
                                  "edits": [{"action": "modify", "path": "calculator.py", "content": candidate}]}])
    return candidate


@pytest.mark.parametrize("defect", [False, True])
def test_review_second_page_survives_abrupt_exit_before_provider(case, defect):
    candidate = large_edit(case)
    before = (case["source"] / "calculator.py").read_bytes()
    answers = [REVIEW] * 16
    if defect:
        answers[1] = {**REVIEW, "summary": "Defect on page two", "verdict": "request_changes"}
    script(case, "reviewer", answers)
    code, status = begin(case, delivery="apply")
    assert code == 3 and status["pending"]["gate"] == "plan"
    directory = case["root"] / "test0001"
    hook = case["tmp"] / "interrupt_review.py"
    hook.write_text('''import os, sys
from scranton_pipeline.nodes import workflow
from scranton_pipeline.cli import main
original = workflow.prepare_review
def interrupt(*args):
    page = original(*args)
    if page.number == 2:
        os._exit(91)
    return page
workflow.prepare_review = interrupt
raise SystemExit(main(sys.argv[1:]))
''')
    process = subprocess.run([sys.executable, str(hook), "resume", "--run-dir", str(directory), "--trust-host",
        "--gate", "plan", "--decision", "approve", "--digest", status["pending"]["digest"]],
        env=os.environ, capture_output=True, timeout=60, check=False)
    assert process.returncode == 91, process.stderr
    code, suspended = cli("status", "--run-dir", directory)
    assert code == 5 and suspended["progress"]["review_pages"]["done"] == 1
    assert (case["source"] / "calculator.py").read_bytes() == before
    assert sum(r["role"] == "reviewer" for r in _rows(directory / "usage.jsonl")) == 1
    code, status = cli("resume", "--run-dir", directory, "--trust-host")
    rows = [e["data"] for e in _rows(directory / "events.jsonl") if e["type"] == "review_page"]
    assert [row["page"] for row in rows] == list(range(1, rows[0]["pages"] + 1))
    assert sum(r["role"] == "reviewer" for r in _rows(directory / "usage.jsonl")) == len(rows)
    review = json.loads((directory / "artifacts/review-0.json").read_text())
    assert review["coverage"]["pages"] == len(rows)
    assert (case["source"] / "calculator.py").read_bytes() == before
    if defect:
        assert code == 4 and status["failure"]["code"] == "review_exhausted", status
        assert review["verdict"] == "request_changes" and "Defect on page two" in review["summary"]
    else:
        assert code == 3 and status["pending"]["gate"] == "delivery", status
        code, applied = decision(case, status)
        assert code == 0 and applied["status"] == "succeeded"
        assert (case["source"] / "calculator.py").read_text() == candidate

"""A red baseline is evidence only for the same, fully observed test failures."""
import sys
from pathlib import Path

import pytest
from test_baseline_comparison import node_log, row
from test_grounding import grounded as grounded  # noqa: PLC0414

from scranton_pipeline.config import CheckConfig
from scranton_pipeline.tools.checks import (
    compare_with_baseline,
    failing_tests,
    failure_feedback,
    run_checks,
)
from scranton_pipeline.tools.sandbox import HostSandbox


def compare(deps, old, now, **updates):
    return compare_with_baseline(row(deps, "verify", now, **updates), [row(deps, "baseline", old)],
                                 run_dir=deps.run_dir, redactor=deps.redactor)


GO = "--- FAIL: TestSum (0.00s)\nFAIL\tfoo/a\t0.001s\n"
JEST = "FAIL a.test.js\n  ● math › sum\nTests: 1 failed, 1 total\n"
TAP = "not ok 1 - error\n  ---\n  location: '/a.test.js:14:1'\n  ...\n# fail 1\n"
CARGO = "Running unittests src/lib.rs (target/debug/deps/app-abcd)\ntest tests::sum ... FAILED\ntest result: FAILED. 1 failed\n"
PY = "FAILED test_x.py::test_sum[2 3] - AssertionError\n"
ONE = node_log(["sum"])


@pytest.mark.parametrize("old,now", [
    (GO, GO + "FAIL foo/b [build failed]\n"),
    (GO, GO.replace("foo/a", "foo/b")),
    (GO, GO + GO),
    (GO, "panic: timeout\n" + GO),
    (PY, PY + "!!!!!!!!!! stopping after 1 failures !!!!!!!!!!\n1 failed in 0.1s\n"),
    (PY, PY + "!!!! Interrupted: 1 error during collection !!!!\n"),
    (PY, PY + "ERROR: command finished with a broken runner\n"),
    (ONE, ONE + "ℹ Error: 40.00% line coverage does not meet threshold of 60%.\n"),
    (TAP, TAP + "# Error: 40.00% line coverage does not meet threshold of 60%.\n"),
    (JEST, JEST + 'Jest: "global" coverage threshold for lines (70%) not met: 41%\n'),
    (JEST, JEST.partition("Tests:")[0]),
    (TAP, TAP.partition("# fail")[0]),
    (ONE, ONE.partition("ℹ tests")[0]),
    (CARGO, CARGO + "error: test failed, to rerun pass --test a\n"),
    (CARGO, CARGO.partition("test result:")[0]),
    (JEST, JEST + "  ● Test suite failed to run\n"),
    (JEST, JEST + "  ● top level\n"),
    (JEST, JEST.replace("a.test", "b.test")),
    (JEST, JEST + "Tests: 2 failed, 1 passed, 3 total\n"),
    (CARGO, CARGO + "test src/lib.rs - f (line 5) ... FAILED\n"),
    (CARGO, CARGO + "error: could not compile app\n"),
    (CARGO, CARGO.replace("lib.rs", "main.rs")),
    (PY, PY + "FAIL Required test coverage of 89% not reached. Total coverage: 30%\n"),
    (PY, PY.replace("2 3", "2 4")),
    (PY.replace("2 3", "a - b"), PY.replace("2 3", "a - c")),
    (PY, PY + "2 failed, 10 passed in 1.01s\n"),
    (PY, PY.replace("FAILED", "ERROR")),
    (ONE, node_log(["sum", "sum"])),
    (ONE, ONE.replace(r"test\x", r"test\y")),
    (ONE, ONE.replace("ℹ fail 1", "ℹ fail 2")),
    (ONE, ONE.replace("ℹ fail 1", "ℹ fail 1\nℹ cancelled 1")),
    (TAP, TAP.replace("a.test", "b.test")),
    (TAP, TAP + "# fail 2\n"),
    (TAP, TAP + "not ok 2 - error\n"),
    ("✖ sum\n", "not ok 1 - sum\n"),
    ("✖ sum [REDACTED]\n", "✖ sum [REDACTED]\n"),
    ("✖ a\n", "✖ a\n✖ " + "x" * 8300 + "\n"),
    ("✖ a\n", "✖ a\n✖ \ufffd\n"),
])
def test_regression_never_counts_as_unchanged(grounded, old, now):
    _, deps = grounded
    result = compare(deps, old, now)
    assert result is None or result["new"]


@pytest.mark.parametrize("old,now", [
    (ONE, ONE.replace(":10:1", ":42:7")),
    (ONE, ONE.replace("✖", "\033[31m✖\033[0m")),
    (TAP, TAP + "not ok 2 - allowed # TODO new api\n"),
    (TAP, TAP + "not ok 2 - disabled # SKIP disabled\n"),
    (TAP, TAP.replace(":14:1", ":22:3")),
    (PY, "\033[31m" + PY + "\033[0m"),
    (GO, GO.replace("0.001s", "0.112s")),
    (JEST, JEST.replace("●", "● Console\n  ●")),
    (PY, "ERROR    root:calc.py:40 noise\nERROR:root:noise\n" + PY),
    (CARGO, CARGO + "error: test failed, to rerun pass --test a\nerror: 1 target failed:\n"),
    (JEST, JEST.replace("1 total", "3 passed, 4 total")),
    (CARGO, CARGO.replace("app-abcd", "app-ef01")),
    (node_log(["sum", "sum"]), ONE),
])
def test_valid_preexisting_failure_remains_tolerable(grounded, old, now):
    _, deps = grounded
    result = compare(deps, old, now)
    assert result is not None and not result["new"] and result["still"] == 1


@pytest.mark.parametrize("updates", [{"exit_code": 2}, {"exit_code": -9}, {"log_truncated": True}])
def test_incomplete_or_different_exit_is_not_evidence(grounded, updates):
    _, deps = grounded
    assert compare(deps, ONE, ONE, **updates) is None


def test_keeps_whole_names_and_identifies_new_log_section(grounded):
    _, deps = grounded
    assert failing_tests(PY + "  ● root case\n") == {"test_x.py::test_sum[2 3]", "root case"}
    old = row(deps, "base", ONE)
    text = node_log(["sum", "sum"]).replace(":11:1", ":12:1").replace("✖", "\033[31m✖\033[0m")
    now = row(deps, "head", text)
    diff = compare_with_baseline(now, [old], run_dir=deps.run_dir, redactor=deps.redactor)
    assert diff["new"] == ["sum"] and not diff["fixed"] and diff["still"] == 1
    now["baseline_comparison"] = diff
    message, = failure_feedback([now], [old], run_dir=deps.run_dir, redactor=deps.redactor, tail_bytes=0)
    assert "detail of the first newly failing test" in message and ":12:1" in message


def test_raw_log_cut_survives_redaction_and_round_trip(grounded, monkeypatch):
    from scranton_pipeline.tools import secrets

    # Clipping must work in isolation and after other accounts were used.
    monkeypatch.setattr(secrets, "_KNOWN", {"unrelated-known-token"})
    _, deps = grounded
    cap = 4096
    base = row(deps, "baseline", "✖ example\nℹ fail 1\n")
    program = ("import sys; sys.stdout.buffer.write('✖ example\\nℹ fail 1\\n'.encode() + b'password=' + "
               "b'x' * 100000 + '\\n✖ extra\\n'.encode()); sys.exit(1)")
    check = CheckConfig(id="unit", argv=[sys.executable, "-c", program])
    current, = run_checks([check], sandbox=HostSandbox(deps.cfg.sandbox, deps.workspace),
                          log_dir=deps.run_dir / "artifacts" / "logs", label="verify",
                          max_log_bytes=cap, stop=None)
    log = Path(current.log_path).read_bytes()
    assert len(log) < cap - 4 and b"extra" not in log and b"[REDACTED]" in log
    result = current.model_dump(mode="json")
    assert compare_with_baseline(result, [base], run_dir=deps.run_dir, redactor=deps.redactor,
                                 max_log_bytes=cap) is None
    assert result["log_truncated"] is True

def test_feedback_chooses_new_origin_when_an_old_failure_of_the_same_name_follows(grounded):
    _, deps = grounded
    old = row(deps, "base", ONE)
    text = node_log(["sum", "sum"]).replace(r"test\x.test.js:10", r"test\new.test.js:10")
    now = row(deps, "head", text)
    now["baseline_comparison"] = compare_with_baseline(now, [old], run_dir=deps.run_dir, redactor=deps.redactor)
    message, = failure_feedback([now], [old], run_dir=deps.run_dir, redactor=deps.redactor, tail_bytes=0)
    assert r"test\new.test.js:10" in message and r"test\x.test.js:11" not in message

@pytest.mark.parametrize("changed", [True, False])
def test_shifted_duplicate_title_from_edited_file_has_no_stable_identity(grounded, monkeypatch, changed):
    from types import SimpleNamespace

    from scranton_pipeline.nodes.workflow import against_baseline

    state, deps = grounded
    state["plan"]["acceptance_criteria"][0]["verified_by"] = "review"
    source = "test/x.test.js" if changed else "math.js"
    monkeypatch.setattr(type(deps), "repo", lambda *a: SimpleNamespace(changed_files=lambda *a: [("M", source)]))
    # A at line 10 fails and B at line 11 passes. Delete one line above,
    # fix A and break B. The log still says line 10, with the same title.
    text = node_log(["sum"], ["sum"])
    state["baseline"] = [row(deps, "baseline", text)]
    current, = against_baseline([row(deps, "verify", text)], state, deps)
    assert bool(current.get("baseline_unchanged")) is not changed

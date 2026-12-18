"""A changed test only demonstrates the code it actually discriminates."""
import json
import sys

import pytest
from test_grounding import grounded as grounded  # noqa: PLC0414
from test_r8 import probe_case

from scranton_pipeline.errors import SuspendRequested
from scranton_pipeline.grounding import recompute_summary
from scranton_pipeline.nodes import grounding
from scranton_pipeline.observability import _rows
from scranton_pipeline.tools.git import WorkspaceRepo
from scranton_pipeline.tools.process import StopSignal
from scranton_pipeline.tools.sandbox import HostSandbox


def configure(state, deps, *scripts):
    first = deps.cfg.checks[0]
    checks = [first.model_copy(update={"id": f"unit{i}", "argv": [sys.executable, "-c", script],
                                      "timeout_s": 1.0 if "time.sleep" in script else 10})
              for i, script in enumerate(scripts)]
    deps.cfg = deps.cfg.model_copy(update={"checks": checks})
    state["checks"] = [{"id": c.id, "status": "passed", "commit": state["workspace"]["head_commit"]} for c in checks]
    state["baseline"] = [{"id": c.id, "status": "passed", "commit": state["workspace"]["base_commit"]} for c in checks]
    return [{"id": f"criterion{i}", "verified_by": "checks", "state": "met_not_demonstrated",
             "by": "none", "checks": [c.id]} for i, c in enumerate(checks)]


@pytest.mark.parametrize("cause", ["setup", "cache", "dirty", "dependency"])
def test_a_probe_must_not_manufacture_a_failure(grounded, cause):
    state, deps = grounded
    probe_case(state, deps)
    (deps.workspace / ".gitignore").write_text("cached\n")
    state["workspace"]["head_commit"] = deps.repo().commit_all("ignore generated output")
    (deps.workspace / "prepared").write_text("ready")
    code = {
        "setup": "assert Path('prepared').read_text() == 'ready'",
        "cache": "assert not Path('cached').exists(); Path('cached').touch()",
        "dirty": "assert not Path('dirty').exists(); Path('dirty').touch()",
        "dependency": "assert Path('test_new.py').is_file() and Path('prepared').is_file()",
    }[cause]
    criteria = configure(state, deps, "from pathlib import Path; " + code)
    main = deps.run_dir / "git"
    before = {f.name: f.read_bytes() for f in (main / "index", main / "HEAD")}
    result = grounding.probe(state, deps, criteria)
    assert result["status"] == "not_demonstrated"
    assert criteria[0]["state"] == "met_not_demonstrated"
    assert not (deps.workspace / "cached").exists()
    assert before == {name: (main / name).read_bytes() for name in before}


@pytest.mark.parametrize("second", ["bad_control", "timeout", "contamination", "valid"])
def test_one_control_or_restored_timeout_cannot_erase_or_manufacture_other_results(grounded, second):
    state, deps = grounded
    probe_case(state, deps)
    first = ("from helper import VALUE\nfrom pathlib import Path\n"
             "if VALUE != 2:\n    Path('dirty').touch()\n    raise SystemExit(1)")
    other = {"bad_control": "raise SystemExit(1)",
             "timeout": "from helper import VALUE\nimport time\nif VALUE != 2: time.sleep(20)",
             "contamination": "from pathlib import Path; assert not Path('dirty').exists()",
             "valid": "from helper import VALUE; assert VALUE == 2"}[second]
    criteria = configure(state, deps, first, other)
    result = grounding.probe(state, deps, criteria)
    assert result["status"] == "demonstrated"
    assert [c["by"] for c in criteria] == ["probe", "probe" if second == "valid" else "none"]
    assert result["pairs"][0] == {"id": "unit0", "control": "passed", "restored": "failed",
                                 "repeat_restored": "failed", "repeat_control": "passed", "status": "demonstrated"}
    assert result["pairs"][1]["restored"] == {
        "bad_control": "not_run", "timeout": "timed_out", "contamination": "passed", "valid": "failed"
    }[second]


@pytest.mark.parametrize("reverse", [False, True])
def test_probe_file_directory_swap_keeps_tests(grounded, reverse):
    state, deps = grounded
    repo = WorkspaceRepo.init(deps.workspace, deps.run_dir / "git")
    path = deps.workspace / "data"

    def write(directory):
        if directory:
            path.mkdir()
            (path / "value").write_text("x")
        else:
            path.write_text("x")

    write(reverse)
    base = repo.commit_all("before")
    if reverse:
        (path / "value").unlink()
        path.rmdir()
    else:
        path.unlink()
    write(not reverse)
    (deps.workspace / "test_new.py").write_text(f"from pathlib import Path\nassert Path('data').is_dir() == {not reverse}")
    head = repo.commit_all("after")
    state["workspace"].update(base_commit=base, head_commit=head)
    criteria = configure(state, deps, "import test_new")
    assert grounding.probe(state, deps, criteria)["status"] == "demonstrated"
    assert path.is_dir() == (not reverse)
    assert repo.head() == head


@pytest.mark.parametrize("arm", ["control", "restored"])
@pytest.mark.parametrize("stop", ["suspend", "cancel"])
def test_interrupted_probe_is_not_a_completed_decision(grounded, monkeypatch, arm, stop):
    state, deps = grounded
    probe_case(state, deps)
    state["checks"] = [{"id": "unit", "status": "passed", "commit": state["workspace"]["head_commit"]}]
    run = HostSandbox.run

    def interrupt(self, argv, **kwargs):
        result = run(self, argv, **kwargs)
        if arm in kwargs["log_path"].name:
            if stop == "suspend":
                deps.stop.request_suspend()
            else:
                deps.stop.cancel_file.touch()
        return result

    with monkeypatch.context() as patch:
        patch.setattr(HostSandbox, "run", interrupt)
        if stop == "suspend":
            with pytest.raises(SuspendRequested):
                grounding.ground(state, deps)
        else:
            assert grounding.ground(state, deps) == {"outcome": "cancelled"}
    assert not _rows(deps.run_dir / "grounding.jsonl")
    assert not (deps.run_dir / "artifacts/grounding.json").exists()
    assert not deps.workspace.with_name("workspace-probe").exists()
    if stop == "suspend":
        deps.stop = StopSignal(deps.run_dir / "cancel")
        grounding.ground(state, deps)
        assert recompute_summary(deps.run_dir)["criteria"][0]["by"] == "probe"


def test_criteria_decision_replay_is_bound_to_check_evidence(grounded):
    state, deps = grounded
    state["baseline"] = [{"id": "unit", "status": "failed"}]
    state["checks"] = [{"id": "unit", "status": "passed", "commit": "head"}]
    grounding.ground(state, deps)
    path = deps.run_dir / "artifacts/grounding.json"
    assert json.loads(path.read_text())["criteria"][0]["state"] == "demonstrated"
    state["checks"][0]["status"] = "failed"
    grounding.ground(state, deps)
    assert json.loads(path.read_text())["criteria"][0]["state"] == "not_met"
    grounding.ground(state, deps)
    assert len(_rows(deps.run_dir / "grounding.jsonl")) == 2

@pytest.mark.parametrize("failures,expected,runs", [
    ([], "not_demonstrated", 2),
    ([1], "inconclusive", 1),
    ([2], "inconclusive", 3),
    ([2, 3, 4], "inconclusive", 4),
    ([2, 3], "demonstrated", 4),
])
def test_probe_confirms_a_difference_in_reverse_order(grounded, failures, expected, runs):
    state, deps = grounded
    probe_case(state, deps)
    counter = deps.run_dir / "invocations"
    program = ("from pathlib import Path\nfrom helper import VALUE\n"
               f"p=Path({str(counter)!r})\n"
               "s=p.read_text() if p.exists() else ''\n"
               "p.write_text(s+str(VALUE))\n"
               f"raise SystemExit(int(len(s)+1 in {failures!r}))")
    criteria = configure(state, deps, program)
    result = grounding.probe(state, deps, criteria)
    assert result["status"] == expected
    assert (criteria[0]["by"] == "probe") == (expected == "demonstrated")
    assert counter.read_text() == "2112"[:runs]


def test_expensive_probe_does_not_spend_the_remaining_delivery_budget(grounded):
    state, deps = grounded
    probe_case(state, deps)
    criteria = configure(state, deps, "import test_new")
    state["checks"][0]["duration_s"] = 90
    state["active_seconds"] = deps.cfg.limits.max_active_seconds - 100
    result = grounding.probe(state, deps, criteria)
    assert result["status"] == "inconclusive"
    assert result["pairs"][0]["reason"] == "budget"
    assert not list((deps.run_dir / "artifacts/logs").glob("probe-*"))


def test_incomplete_probe_explains_why_links_were_refused(grounded):
    state, deps = grounded
    probe_case(state, deps)
    criteria = configure(state, deps, "import test_new")
    try:
        (deps.workspace / "local-link").symlink_to(deps.workspace / "test_new.py")
    except OSError:
        pytest.skip("local filesystem does not support creating symlinks")
    assert grounding.probe(state, deps, criteria)["reason"] == "lane_link"


def test_replays_older_receipt_without_another_command(grounded, monkeypatch):
    state, deps = grounded
    probe_case(state, deps)
    key = grounding.digest({"head": state["workspace"]["head_commit"], "plan": None, "review": None})
    path = deps.run_dir / "artifacts" / "grounding.json"
    path.parent.mkdir(exist_ok=True)
    path.write_text(json.dumps({"identity": key}))
    monkeypatch.setattr(grounding, "probe", lambda *a: pytest.fail("the old decision already completed"))
    assert grounding.ground(state, deps) == {}

def test_all_256_confirmation_sequences_require_success_on_both_controls_and_failure_on_both_restores():
    from itertools import product

    from scranton_pipeline.nodes.probe import compare_pair
    for sequence in product(("passed", "failed", "error", "timed_out"), repeat=4):
        row = {"status": "inconclusive"}
        trace = []

        def observe(arm, trace=trace, sequence=sequence):
            trace.append(arm)
            return sequence[len(trace) - 1]

        compare_pair(row, observe)
        if sequence == ("passed", "failed", "failed", "passed"):
            assert row["status"] == "demonstrated" and len(trace) == 4
        elif sequence[:2] == ("passed", "passed"):
            assert row["status"] == "not_demonstrated" and len(trace) == 2
        else:
            assert row["status"] == "inconclusive"
        assert trace == ["control", "restored", "repeat_restored", "repeat_control"][:len(trace)]


def test_late_budget_stop_keeps_a_completed_independent_comparison(grounded, monkeypatch):
    state, deps = grounded
    probe_case(state, deps)
    criteria = configure(state, deps, "import test_new", "import test_new")
    clock = [0.0]
    run = HostSandbox.run

    def overrun(self, argv, **kwargs):
        if kwargs["log_path"].name.endswith("unit1.log"):
            clock[0] += 3000
        return run(self, argv, **kwargs)

    monkeypatch.setattr("scranton_pipeline.nodes.probe.monotonic", lambda: clock[0])
    monkeypatch.setattr(HostSandbox, "run", overrun)
    result = grounding.probe(state, deps, criteria)
    assert result["status"] == "demonstrated"
    assert result["pairs"][1]["reason"] == "budget"
    assert [c["by"] for c in criteria] == ["probe", "none"]


def test_drift_never_earns_evidence(grounded, monkeypatch):
    state, deps = grounded
    probe_case(state, deps)
    criteria = configure(state, deps, "import test_new")
    run = HostSandbox.run

    def change(self, *args, **kwargs):
        result = run(self, *args, **kwargs)
        (deps.workspace / "prepared").write_text("different")
        return result

    monkeypatch.setattr(HostSandbox, "run", change)
    result = grounding.probe(state, deps, criteria)
    assert result["reason"] == "workspace_changed"
    assert result["status"] == "inconclusive"
    assert criteria[0]["by"] == "none"


def test_reverting_a_new_directory_does_not_remove_other_inputs(grounded):
    state, deps = grounded
    path = deps.workspace / "dir"
    path.write_text("before")
    repo = WorkspaceRepo.init(deps.workspace, deps.run_dir / "git")
    base = repo.commit_all("before")
    path.unlink()
    path.mkdir()
    (path / "calc.py").write_text("after")
    (path / "test_new.py").write_text("# test")
    head = repo.commit_all("change")
    state["workspace"].update(base_commit=base, head_commit=head)
    criteria = configure(state, deps, "from pathlib import Path; assert Path('dir/test_new.py').is_file()")
    result = grounding.probe(state, deps, criteria)
    assert result["status"] == "inconclusive"
    assert result["reason"] == "restore_failed"
    assert criteria[0]["by"] == "none"

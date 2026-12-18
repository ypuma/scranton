"""The durable approval is bound to the exact interruption, never status.json."""
import json
import sqlite3

import pytest

from scranton_pipeline import observability, runner
from scranton_pipeline.demo import fixture
from scranton_pipeline.errors import EngineError, SuspendRequested
from scranton_pipeline.observability import iter_rows, read_status


def start(run):
    return runner.start(source=run / "demo-source", cfg=fixture.config(run, sandbox="host"), task="Fix addition",
                        run_root=run.parent, workspace_root=run.parent / "copies", run_id=run.name,
                        delivery="apply", demo=True, trust_host=True)


def answer(run, pending, choice="approve"):
    return runner.resume(run, gate=pending["gate"], digest=pending["digest"], decision=choice, trust_host=True)


def events(run, kind):
    return [event["data"] for event in iter_rows(run / "events.jsonl") if event["type"] == kind]


@pytest.mark.parametrize("cancel", [True, False])
def test_interrupt_before_the_first_checkpoint(tmp_path, monkeypatch, cancel):
    run = tmp_path / "input0001"
    with monkeypatch.context() as patch:
        def before_graph(*args, **kw):
            raise SuspendRequested
        patch.setattr(runner, "drive", before_graph)
        with pytest.raises(SuspendRequested):
            start(run)
    assert runner.status_run(run).status == "suspended"
    result = runner.cancel(run) if cancel else runner.resume(run, trust_host=True)
    assert result.status == ("cancelled" if cancel else "awaiting_approval")
    assert result.usage["calls"] == (0 if cancel else 2)
    assert events(run, "run_started") == [{}]


@pytest.mark.parametrize("tamper", ["database", "metadata", "workspace"])
def test_restart_is_not_authorized_by_a_running_status(tmp_path, tamper):
    run = tmp_path / "changed01"
    status = start(run)
    path = tmp_path / "copies" / run.name
    if tamper == "database":
        (run / "checkpoints.sqlite").unlink()
    if tamper == "metadata":
        metadata = json.loads((run / "run.json").read_bytes())
        metadata["task"] = "Another task"
        (run / "run.json").write_text(json.dumps(metadata))
    if tamper == "workspace":
        path.rename(tmp_path / "held")
        path.mkdir()
    (path / "private.txt").write_text("keep")
    stale = status.model_copy(update={"status": "running", "pending": None})
    runner.write_status(run, stale)
    if tamper == "workspace":
        runner.write_status(run, status)
        result = answer(run, status.pending)
        assert not (result.delivery or {}).get("applied")
        assert result.status == "failed" and result.failure["code"] == "workspace_changed"
    else:
        with pytest.raises(EngineError) as error:
            runner.resume(run, trust_host=True)
        assert error.value.code in {"missing_checkpoint", "run_changed"}
    assert (path / "private.txt").read_text() == "keep"
    assert len(events(run, "llm_call")) == 2


@pytest.mark.parametrize("started", [False, True])
def test_no_recursive_removal_before_verifying_the_workspace(tmp_path, monkeypatch, started):
    run = tmp_path / "workspace1"
    workspace = tmp_path / "copies" / run.name
    from scranton_pipeline.nodes import workflow

    def stop(*args, **kwargs):
        raise SuspendRequested

    with monkeypatch.context() as patch:
        patch.setattr(workflow, "snapshot_source" if started else "prepare_workspace", stop)
        assert start(run).status == "suspended"
    if workspace.exists():
        workspace.rename(tmp_path / "interrupted")
    workspace.mkdir(parents=True)
    (workspace / "mine").write_text("preserve")
    result = runner.resume(run, trust_host=True)
    assert (workspace / "mine").read_text() == "preserve"
    assert result.status == "failed" and result.failure["code"] == "workspace_changed"
    assert result.usage["calls"] == 0


@pytest.mark.parametrize("which", ["plan", "delivery"])
@pytest.mark.parametrize("decision", ["approve", "reject"])
def test_recover_decision_before_graph_submission(tmp_path, monkeypatch, which, decision):
    run = tmp_path / "receipt01"
    status = start(run)
    if which == "delivery":
        status = answer(run, status.pending)
    with monkeypatch.context() as patch:
        invoke = runner.recovery.Submission.command

        def stop(self, directory):
            invoke(self, directory)
            raise SuspendRequested

        patch.setattr(runner.recovery.Submission, "command", stop)
        assert answer(run, status.pending, decision).status == "suspended"
    # A stale observer tries to restore the previous gate. The saved
    # decision must be authoritative even before the graph sees Command.
    prior = read_status(run)
    runner.write_status(run, status)
    with pytest.raises(EngineError) as error:
        answer(run, status.pending, "reject" if decision == "approve" else "approve")
    assert error.value.code == "stale_digest"
    runner.write_status(run, prior)
    if decision == "reject" or which == "delivery":
        monkeypatch.setattr(runner, "build_chat_model", lambda *a, **k: pytest.fail("A saved answer needs no model"))
        monkeypatch.setattr(runner, "resume_completion_config", lambda *a: pytest.fail("Rebound completion helper"))
    result = runner.resume(run, trust_host=True)
    if which == "plan" and decision == "approve":
        assert result.pending["gate"] == "delivery"
        result = answer(run, result.pending)
    assert result.status == ("rejected" if which == "plan" and decision == "reject" else "succeeded")
    assert ("a + b" in (run / "demo-source" / "calculator.py").read_text()) == (decision == "approve")
    assert [r["decision"] for r in events(run, "gate_decided") if r["gate"] == which] == [decision]


def test_gate_receipt_does_not_replace_artifact_validation(tmp_path, monkeypatch):
    run = tmp_path / "receipt02"
    status = start(run)
    with monkeypatch.context() as patch:
        record = runner.recovery.Gate.record

        def stop(self, directory, answer):
            record(self, directory, answer)
            raise SuspendRequested

        patch.setattr(runner.recovery.Gate, "record", stop)
        assert answer(run, status.pending).status == "suspended"
    path = run / "artifacts" / "plan.json"
    original = path.read_bytes()
    path.write_bytes(b"{}")
    with pytest.raises(EngineError) as error:
        runner.resume(run, trust_host=True)
    assert error.value.code == "stale_digest"
    assert not events(run, "gate_decided")
    path.write_bytes(original)
    assert runner.resume(run, trust_host=True).pending["gate"] == "delivery"


@pytest.mark.parametrize("after", [False, True])
def test_terminal_commit_survives_an_event_error(tmp_path, monkeypatch, after):
    run = tmp_path / "finished1"
    status = answer(run, start(run).pending)
    emit = observability.EventLog.emit

    def fault(self, event_type, **data):
        if event_type == "run_finished":
            if after:
                emit(self, event_type, **data)
            raise OSError("Temporary event write error")
        return emit(self, event_type, **data)

    with monkeypatch.context() as patch:
        patch.setattr(observability.EventLog, "emit", fault)
        result = answer(run, status.pending)
    assert result.status == read_status(run).status == "succeeded"
    for _ in range(2):
        assert runner.resume(run, trust_host=True).status == "succeeded"
    assert events(run, "run_finished") == [{"status": "succeeded"}]
    assert len(events(run, "llm_call")) == 4


def test_pre_upgrade_checkpoint_with_no_receipts(tmp_path):
    run = tmp_path / "legacy001"
    status = start(run)
    with sqlite3.connect(run / "checkpoints.sqlite") as db:
        db.execute("DROP TABLE IF EXISTS scranton_receipts")
    db.close()
    assert answer(run, status.pending).pending["gate"] == "delivery"


@pytest.mark.parametrize(("gate", "choice"), [("plan", "reject"), ("delivery", "reject"), ("delivery", "approve")])
def test_local_decision_after_signout(case, monkeypatch, gate, choice):
    from scranton_pipeline.config import EngineConfig
    from scranton_pipeline.tools import secrets

    # An unused reviewer would have to reconstruct the model and look up a key.
    # No test connects to a provider. Active model turns use the scripted roles.
    monkeypatch.setattr(secrets, "_KNOWN", set())
    placeholder = "formerly-known-literal"
    monkeypatch.setenv("SCRANTON_PIPELINE_KEY_REVIEWER", placeholder)
    case["cfg"]["models"]["reviewer"] = {
        "provider": "openai_compatible", "model": "offline", "base_url": "https://example.invalid/v1",
        "api_key_env": "SCRANTON_PIPELINE_KEY_REVIEWER"}
    case["cfg"]["review"] = {"enabled": False}
    case["cfg"]["conversation"] = True
    run = case["root"] / "localend1"
    status = runner.start(source=case["source"], cfg=EngineConfig.model_validate(case["cfg"]),
                          task="Fix addition (" + placeholder + ")", run_root=run.parent, run_id=run.name,
                          delivery="apply", trust_host=True)
    if gate == "delivery":
        status = answer(run, status.pending)
    assert status.pending["gate"] == gate
    monkeypatch.delenv("SCRANTON_PIPELINE_KEY_REVIEWER")
    monkeypatch.setattr(secrets, "_KNOWN", set())
    monkeypatch.setattr(runner, "build_chat_model", lambda *a, **k: pytest.fail("Constructed a model after the last turn"))
    result = answer(run, status.pending, choice)
    assert result.status == ("rejected" if gate == "plan" else "succeeded")
    assert result.task == "Fix addition ([REDACTED])"
    assert result.usage["calls"] == status.usage["calls"]
    assert bool(result.delivery and result.delivery.get("applied")) == (choice == "approve")
    for path in ["run.json", "status.json", "delivery/reply.json", "delivery/report.json", "delivery/report.md", "events.jsonl"]:
        assert placeholder not in (run / path).read_text()


@pytest.mark.parametrize("node", ["apply_to_source", "finalize"])
def test_resume_after_approved_checkpoint_is_local(tmp_path, monkeypatch, node):
    run = tmp_path / "aftergate"
    status = answer(run, start(run).pending)
    with monkeypatch.context() as patch:
        emit = observability.EventLog.emit

        def stop(self, event_type, **data):
            if event_type == "node_started" and data.get("node") == node:
                raise SuspendRequested
            return emit(self, event_type, **data)

        patch.setattr(observability.EventLog, "emit", stop)
        assert answer(run, status.pending).status == "suspended"
    monkeypatch.setattr(runner, "build_chat_model", lambda *a, **k: pytest.fail("Rebuilt a model for delivery"))
    result = runner.resume(run, trust_host=True, local_only=True)
    assert result.status == "succeeded"
    assert result.delivery["applied"] is True
    assert len(events(run, "gate_decided")) == 2


def test_local_resume_refuses_a_model_turn_before_creating_an_account(tmp_path, monkeypatch):
    run = tmp_path / "noaccess"
    status = start(run)
    with monkeypatch.context() as patch:
        patch.setattr(runner, "build_chat_model", lambda *a, **k: pytest.fail("Constructed a model"))
        with pytest.raises(EngineError) as error:
            runner.resume(run, trust_host=True, local_only=True, gate="plan", decision="approve",
                          digest=status.pending["digest"])
        assert error.value.code == "model_unavailable"
    assert read_status(run).pending == status.pending
    assert not events(run, "gate_decided")
    assert answer(run, status.pending).pending["gate"] == "delivery"


def test_model_free_resume_cannot_approve_a_plan(case, monkeypatch):
    from scranton_pipeline.config import EngineConfig

    case["cfg"]["models"]["implementer"] = {
        "provider": "openai_compatible", "model": "offline", "base_url": "https://example.invalid/v1",
        "api_key_env": "SCRANTON_PIPELINE_KEY_IMPLEMENTER"}
    run = case["root"] / "localend2"
    monkeypatch.setenv("SCRANTON_PIPELINE_KEY_IMPLEMENTER", "fixture-old")
    status = runner.start(source=case["source"], cfg=EngineConfig.model_validate(case["cfg"]),
                          task="Fix addition", run_root=run.parent, run_id=run.name, trust_host=True)
    monkeypatch.delenv("SCRANTON_PIPELINE_KEY_IMPLEMENTER")
    with pytest.raises(EngineError) as error:
        answer(run, status.pending)
    assert error.value.code == "api_key_missing"
    assert read_status(run).pending == status.pending
    assert not events(run, "gate_decided")
    assert answer(run, status.pending, "reject").status == "rejected"

@pytest.mark.parametrize("operation", ["reject", "cancel", "failure"])
def test_optional_patch_unavailable_does_not_strand_terminal_status(tmp_path, operation):
    run = tmp_path / "partial01"
    status = start(run)
    if operation != "reject":
        status = answer(run, status.pending)
    (run / "git" / "objects").rename(tmp_path / "objects")
    if operation == "failure":
        result = answer(run, status.pending)
    elif operation == "cancel":
        result = runner.cancel(run)
    else:
        result = answer(run, status.pending, "reject")
    expected = {"failure": "failed", "reject": "rejected", "cancel": "cancelled"}[operation]
    assert result.status == read_status(run).status == expected
    assert result.artifacts["diff"] is None
    assert result.pid is None
    assert any(event.get("code") == "partial_diff_unavailable" for event in events(run, "warning"))
    assert "partial patch" in (run / "delivery/report.md").read_text().lower()
    assert events(run, "run_finished") == [{"status": expected}]
    assert "return a - b" in (run / "demo-source/calculator.py").read_text()


@pytest.mark.parametrize("fault", ["engine", "os"])
def test_report_failure_resumes_the_finish_without_redelivering(tmp_path, monkeypatch, fault):
    from scranton_pipeline import report
    from scranton_pipeline.errors import FailureClass

    run = tmp_path / "finish001"
    status = answer(run, start(run).pending)
    with monkeypatch.context() as patch:
        def stop(*args, **kwargs):
            if fault == "engine":
                raise EngineError(FailureClass.INFRASTRUCTURE, "cannot_publish", "Temporary write failure")
            raise OSError("Temporary write failure")

        patch.setattr(report, "write_report", stop)
        result = answer(run, status.pending)
    assert result.status == read_status(run).status == "suspended"
    assert result.node == "finalize"
    assert result.delivery["applied"] is True
    assert not events(run, "run_finished")
    path = run / "demo-source/calculator.py"
    assert "return a + b" in path.read_text()
    path.write_text("changed by the editor")
    final = runner.resume(run, trust_host=True)
    assert final.status == "succeeded"
    assert path.read_text() == "changed by the editor"
    assert len(events(run, "gate_decided")) == 2
    assert events(run, "run_finished") == [{"status": "succeeded"}]


def test_cancel_integration_does_not_reset_a_replaced_workspace(tmp_path):
    run = tmp_path / "replace01"
    answer(run, start(run).pending)
    cfg = runner.load_config(run / "config.json")
    with runner.owner(run), runner.dependencies(run, cfg, trust_host=True, models=False) as deps:
        snapshot = runner.build_graph(deps).get_state({"configurable": {"thread_id": run.name}})
        # Model the cancellation of a wave after a successful merge. The
        # integration rollback would normally reset tracked files to green.
        state = {**snapshot.values, "mode": "integration", "outcome": "cancelled",
                 "wave": {"number": 0, "indices": [], "records": [{"step_id": "step:fix"}]}}
        deps.workspace.rename(tmp_path / "held")
        deps.workspace.mkdir()
        tracked = deps.workspace / "calculator.py"
        tracked.write_text("private replacement")
        runner.finalize_out_of_band(state, deps)
        assert tracked.read_text() == "private replacement"
        assert list(deps.workspace.iterdir()) == [tracked]
    assert read_status(run).status == "cancelled"
    assert any(event.get("code") == "rollback_failed" for event in events(run, "warning"))


@pytest.mark.parametrize("cut", ["before", "after", "cleanup"])
def test_a_recovered_merge_has_one_durable_notification(tmp_path, monkeypatch, cut):
    from scranton_pipeline.nodes import parallel

    run = tmp_path / "test0001"
    status = fixture.run_demo(run.parent, run_id=run.name, workspace_root=tmp_path / "copies",
                              scenario="parallel", delivery="apply", sandbox="host")
    assert status.pending["gate"] == "plan"
    emit = observability.EventLog.emit
    cleanup = parallel.cleanup_lanes

    def stop(self, event_type, *args, **kwargs):
        if event_type == "wave_merged" and cut == "before":
            raise SuspendRequested()
        result = emit(self, event_type, *args, **kwargs)
        if event_type == "wave_merged" and cut == "after":
            raise SuspendRequested()
        return result

    def stopped(state, deps):
        if cut == "cleanup" and (run / "artifacts/wave-1.json").exists():
            raise SuspendRequested()
        cleanup(state, deps)

    with monkeypatch.context() as patch:
        patch.setattr(observability.EventLog, "emit", stop)
        patch.setattr(parallel, "cleanup_lanes", stopped)
        assert answer(run, status.pending).status == "suspended"
    assert (run / "artifacts/wave-1.json").exists()
    recovered = runner.resume(run, trust_host=True)
    assert recovered.pending["gate"] == "delivery"
    assert events(run, "wave_merged") == [{"wave": 1, "merged": ["fix", "multiply"], "failed": []}]
    assert recovered.progress["steps_done"] == 2


@pytest.mark.parametrize("cut", ["removed", "swapped", "after_reset", "corrupt_object", "before_commit"])
def test_merge_uses_the_passed_private_commit_even_without_the_lane_checkout(tmp_path, monkeypatch, cut):
    from scranton_pipeline.nodes import parallel
    from scranton_pipeline.tools.git import WorkspaceRepo

    run = tmp_path / "test0001"
    status = fixture.run_demo(run.parent, run_id=run.name, workspace_root=tmp_path / "copies",
                              scenario="parallel", delivery="apply", sandbox="host")
    merge = parallel.merge_wave
    reset = WorkspaceRepo.reset_hard
    restore = WorkspaceRepo.restore_into
    commit_paths = WorkspaceRepo.commit_paths
    private = tmp_path / "copies" / (run.name + "-l1-0")
    saved = private / "calculator.py"
    merging = False

    def change(state, deps):
        nonlocal merging
        assert state["lanes"]["fix"]["state"] == "passed"
        merging = True
        if cut in {"removed", "swapped"}:
            private.rename(tmp_path / "moved")
            if cut == "swapped":
                private.mkdir()
                saved.write_text("unchanged")
        return merge(state, deps)

    def after_reset(self, commit):
        reset(self, commit)
        if merging and self.workspace == private and cut == "after_reset":
            saved.write_text("def add(a, b): return a + b  # UNVERIFIED\n")

    def corrupt(self, tree, commit, paths, scratch):
        restore(self, tree, commit, paths, scratch)
        if "calculator.py" in paths and cut == "corrupt_object":
            (tree / "calculator.py").write_text("def add(a, b): return a + b  # UNVERIFIED\n")

    def change_at_commit(self, paths, message):
        if merging and "calculator.py" in paths and cut == "before_commit":
            (self.workspace / "calculator.py").write_text("def add(a, b): return a + b  # UNVERIFIED\n")
        return commit_paths(self, paths, message)

    with monkeypatch.context() as patch:
        patch.setattr(parallel, "merge_wave", change)
        patch.setattr(WorkspaceRepo, "commit_paths", change_at_commit)
        patch.setattr(WorkspaceRepo, "reset_hard", after_reset)
        patch.setattr(WorkspaceRepo, "restore_into", corrupt)
        result = answer(run, status.pending)
    if cut == "swapped":
        assert saved.read_text() == "unchanged"
    if cut in {"corrupt_object", "before_commit"}:
        assert result.status == "failed" and result.failure["code"] == "lane_changed"
        return
    assert result.status == "awaiting_approval", result.failure
    assert result.pending["gate"] == "delivery"
    final = answer(run, result.pending)
    assert final.status == "succeeded"
    assert (run / "demo-source/calculator.py").read_text() == "def add(a, b):\n    return a + b\n"
    assert (run / "demo-source/multiplier.py").read_text() == "def multiply(a, b):\n    return a * b\n"

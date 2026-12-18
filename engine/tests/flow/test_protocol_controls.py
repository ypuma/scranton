"""Credentials that coincide with serialized control data must not break recovery."""
import json

import pytest

from scranton_pipeline.config import EngineConfig
from scranton_pipeline.observability import read_status
from scranton_pipeline.runner import resume, start
from scranton_pipeline.tools import secrets


@pytest.mark.parametrize("placeholder", ["plan", "delivery", "status", "done", "test", "task", "true", "null", "0", 'fixture"\\line'])
def test_local_role_key_keeps_gate_and_report_valid(case, monkeypatch, placeholder):
    monkeypatch.setattr(secrets, "_KNOWN", set())
    monkeypatch.setenv("SCRANTON_PIPELINE_KEY_PLANNER", placeholder)
    run = case["root"] / "localkey"
    task = f"Fix arithmetic ({placeholder})"
    start(source=case["source"], task=task, cfg=EngineConfig.model_validate(case["cfg"]),
          run_root=case["root"], run_id=run.name, delivery="apply", trust_host=True)
    for gate, phase in [("plan", "approve_plan"), ("delivery", "deliver")]:
        saved = read_status(run)
        assert saved.status == "awaiting_approval", saved.failure
        assert saved.phase == phase
        assert saved.pending["gate"] == gate
        assert saved.task == "Fix arithmetic ([REDACTED])"
        assert len(saved.pending["digest"]) == 64
        resume(run, gate=gate, digest=saved.pending["digest"], decision="approve", trust_host=True)
    final = read_status(run)
    assert final.status == "succeeded" and final.phase == "done"
    assert final.delivery["applied"] is True
    assert b"return a + b" in (case["source"] / "calculator.py").read_bytes()
    report = json.loads((run / "delivery/report.json").read_text())
    assert report["status"] == "succeeded"
    assert report["task"] == "Fix arithmetic ([REDACTED])"
    assert report["delivery"]["applied"] is True
    waits = [row for row in map(json.loads, (run / "events.jsonl").read_text().splitlines()) if row["type"] == "gate_waiting"]
    assert [row["data"]["gate"] for row in waits] == ["plan", "delivery"]


@pytest.mark.parametrize("gate", ["plan", "delivery"])
def test_gate_rechecks_the_checkpoint_artifact_when_display_path_is_stale(case, gate):
    from pathlib import Path

    from scranton_pipeline.errors import EngineError

    run = case["root"] / "copytest"
    start(source=case["source"], task="Fix addition", cfg=EngineConfig.model_validate(case["cfg"]),
          run_root=case["root"], run_id=run.name, delivery="apply", trust_host=True)
    if gate == "delivery":
        resume(run, gate="plan", digest=read_status(run).pending["digest"], decision="approve", trust_host=True)
    status = json.loads((run / "status.json").read_text())
    artifact = Path(status["pending"]["path"])
    original = artifact.read_bytes()
    copy = case["tmp"] / "stale-copy"
    copy.write_bytes(original)
    status["pending"]["path"] = str(copy)
    (run / "status.json").write_text(json.dumps(status))
    artifact.write_bytes(original + b"\n")
    args = {"gate": gate, "digest": status["pending"]["digest"], "decision": "approve", "trust_host": True}
    with pytest.raises(EngineError) as error:
        resume(run, **args)
    assert error.value.code == "stale_digest"
    assert b"return a - b" in (case["source"] / "calculator.py").read_bytes()
    artifact.write_bytes(original)
    copy.unlink()
    assert resume(run, **args).status == ("awaiting_approval" if gate == "plan" else "succeeded")

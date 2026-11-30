import json

from scranton_pipeline.demo.fixture import PLAN
from scranton_pipeline.graph import feedback_summary
from scranton_pipeline.skills import experience, learn, store
from scranton_pipeline.skills.assess import Policy, gaps
from scranton_pipeline.tools.secrets import Redactor

from .conftest import READS, REVIEW_OK
from .test_lifecycle import BAD, FIX


def event(type, node=None, **data):
    return {"seq": 0, "ts": "t", "run_id": "r", "type": type, "node": node, "data": data}


def call(role, situation, scope, *, violations=None, shown=None, lane=None, graded=True):
    extra = {"lane": lane} if lane else {}
    rows = [event("procedure", role=role, scope=scope, situation=situation, matched=False, **extra)]
    if shown is not None:
        rows.append(event("skills", role=role, scope=scope, situation=situation, shown=shown, **extra))
    rows.append(event("llm_call", role=role, ok=True, input_tokens=10, output_tokens=5, **extra))
    if graded:
        rows.append(event("grounding", role=role, scope=scope, accepted=not violations, violations=violations or [], **extra))
    return rows


def write_run(directory, run_id, events, *, status="succeeded", failure=None, grounding=(), arms=None):
    directory.mkdir(parents=True)
    (directory / "artifacts").mkdir()
    (directory / "run.json").write_text(json.dumps({"run_id": run_id, "created_at": "2026-01-01T00:00:00+00:00", "engine_version": "0.1.0",
                                                    **({"skills": {"enabled": True, "revision": 3, "digest": "d"}} if arms is not None else {})}))
    (directory / "status.json").write_text(json.dumps({"status": status, "failure": failure}))
    (directory / "config.json").write_text(json.dumps({"models": {r: {"provider": "scripted", "model": "demo"} for r in ("planner", "implementer", "reviewer")}}))
    (directory / "events.jsonl").write_text("".join(json.dumps(e) + "\n" for e in events))
    (directory / "grounding.jsonl").write_text("".join(json.dumps(r) + "\n" for r in grounding))
    (directory / "usage.jsonl").write_text("".join(json.dumps({"input_tokens": 10, "output_tokens": 5}) + "\n" for e in events if e["type"] == "llm_call"))
    if arms is not None:
        (directory / "artifacts" / "skills.json").write_text(json.dumps({"arms": arms}))
    return directory


def test_extract_signals_lanes_next_fail_routes_nodes(tmp_path):
    events = [
        *call("planner", "plan.start", "plan:r0", violations=["unseen_target"], shown=["read-first-abc123"]),
        *call("planner", "plan.repair", "plan:r0", graded=False),
        *call("planner", "plan.repair", "plan:r0"),
        event("route", **{"from": "plan", "to": "approve_plan", "reason": "plan_valid"}),
        event("node_finished", node="plan", duration_s=1.25), event("node_finished", node="plan", duration_s=0.5),
        *call("implementer", "implement.start", "step:a", lane="a"),
        *call("implementer", "implement.start", "step:b", lane="b", violations=["unseen_target"]),
        *call("implementer", "implement.checks_failed", "step:a", lane="a"),
        *call("reviewer", "review.start", "review:0"),
    ]
    grounding = [{"type": "settings", "mode": "enforce"},
                 {"type": "output", "role": "planner", "scope": "plan:r0", "lane": None, "violations": [{"kind": "unseen_target", "detail": "calculator.py sk-" + "b" * 40}]},
                 {"type": "output", "role": "planner", "scope": "plan:r0", "lane": None, "violations": []},
                 {"type": "output", "role": "implementer", "scope": "step:b", "lane": "b", "violations": [{"kind": "unseen_target", "detail": "x" * 500}]}]
    run = write_run(tmp_path / "run1", "run00001", events, status="failed", failure={"code": "review_rejected"},
                    grounding=grounding, arms={"read-first-abc123": "treatment"})
    record = experience.extract(run)
    assert record is not None
    calls = [(c["role"], c["lane"], c["situation"], c["signals"], c["shown"]) for c in record["calls"]]
    assert calls == [
        ("planner", None, "plan.start", ["next:plan.repair", "violation:unseen_target"], ["read-first-abc123"]),
        ("planner", None, "plan.repair", ["next:plan.repair"], []),
        ("planner", None, "plan.repair", [], []),
        ("implementer", "a", "implement.start", ["next:implement.checks_failed"], []),
        ("implementer", "b", "implement.start", ["violation:unseen_target"], []),
        ("implementer", "a", "implement.checks_failed", [], []),
        ("reviewer", None, "review.start", ["fail:review_rejected"], []),
    ]
    assert record["status"] == "failed" and record["failure"] == "review_rejected" and record["revision"] == 3
    assert record["arms"] == {"read-first-abc123": "treatment"} and record["llm_calls"] == 7 and record["tokens"] == 105
    assert record["routes"] == {"plan>approve_plan:plan_valid": 1} and record["nodes"] == {"plan": {"n": 2, "s": 1.75}}
    assert record["models"]["planner"] == "scripted:demo" and record["ts"].startswith("2026")
    details = record["details"]
    assert [(d["situation"], d["signal"]) for d in details] == [("plan.start", "violation:unseen_target"), ("implement.start", "violation:unseen_target")]
    assert "sk-bbbb" not in json.dumps(record) and len(details[1]["detail"]) == 200
    assert experience.extract(run) == record


def test_extract_skips_unfinished_and_human_ended_runs(tmp_path):
    for index, status in enumerate(("running", "awaiting_approval", "rejected", "cancelled")):
        run = write_run(tmp_path / status, f"run0000{index}", call("planner", "plan.start", "plan:r0"), status=status)
        assert experience.extract(run) is None
        assert experience.ingest(run, tmp_path / "lib") is False
    assert not (tmp_path / "lib" / "experience.jsonl").exists()


def test_ingest_is_idempotent_and_trims(tmp_path, monkeypatch):
    library = tmp_path / "lib"
    first = write_run(tmp_path / "a", "runaaaaa", call("planner", "plan.start", "plan:r0"))
    assert experience.ingest(first, library) is True
    assert experience.ingest(first, library) is False
    assert [r["seq"] for r in store.records(library)] == [1]
    monkeypatch.setattr(experience, "KEEP_RECORDS", 3)
    for index in range(4):
        experience.ingest(write_run(tmp_path / f"r{index}", f"runbbbb{index}", call("planner", "plan.start", "plan:r0")), library)
    rows = store.records(library)
    assert [r["run_id"] for r in rows] == ["runbbbb1", "runbbbb2", "runbbbb3"] and [r["seq"] for r in rows] == [3, 4, 5]
    monkeypatch.setattr(experience, "KEEP_CALLS", 2)
    many = write_run(tmp_path / "many", "runccccc", [e for i in range(5) for e in call("planner", "plan.start", f"plan:r{i}")])
    assert len(experience.extract(many)["calls"]) == 2


def test_failure_feedback_explains_next_signals_per_lane(tmp_path):
    secret = "sk-" + "c" * 40
    events = [
        *call("implementer", "implement.start", "step:a", lane="a"),
        *call("implementer", "implement.start", "step:b", lane="b"),
        event("feedback", node="verify", kind="checks_failed", summary="old lane a", lane="a"),
        event("feedback", node="verify", kind="checks_failed", summary="Required checks failed | unit: exit 1 " + secret + " " + "y" * 400, lane="a"),
        event("feedback", node="verify", kind="checks_failed", summary="lane b only", lane="b"),
        *call("implementer", "implement.checks_failed", "step:a", lane="a"),
        *call("implementer", "implement.edits_rejected", "step:b", lane="b"),
        *call("implementer", "implement.review_changes", "step:a", lane="a"),
        *call("implementer", "implement.start", "review:1"),
        event("feedback", node="review", kind="review_changes", summary="Reviewer wants a test"),
        *call("implementer", "implement.review_changes", "review:1"),
        # No feedback since the previous call: the signal stays but carries no detail.
        *call("implementer", "implement.repair", "review:1"),
    ]
    record = experience.extract(write_run(tmp_path / "run", "runfeed1", events))
    details = [(d["situation"], d["signal"], d["detail"]) for d in record["details"]]
    assert [d[:2] for d in details] == [("implement.start", "next:implement.checks_failed"), ("implement.start", "next:implement.edits_rejected"),
                                        ("implement.start", "next:implement.review_changes")]
    assert details[0][2].startswith("Required checks failed | unit: exit 1 ") and secret not in json.dumps(record)
    assert len(details[0][2]) == 300 and details[1][2] == "lane b only" and details[2][2] == "Reviewer wants a test"
    signals = [(c["lane"], c["situation"], c["signals"]) for c in record["calls"]]
    assert (None, "implement.review_changes", ["next:implement.repair"]) in signals
    assert ("a", "implement.checks_failed", ["next:implement.review_changes"]) in signals


def test_violation_and_feedback_details_share_the_cap(tmp_path):
    events = [e for i in range(6) for e in (*call("planner", "plan.start" if i == 0 else "plan.repair", "plan:r0", violations=["unseen_target"]),
                                            event("feedback", node="plan", kind="output_invalid", summary=f"invalid {i}"))]
    grounding = [{"type": "output", "role": "planner", "scope": "plan:r0", "lane": None,
                  "violations": [{"kind": "unseen_target", "detail": f"v{i}-{j}"} for j in range(2)]} for i in range(6)]
    record = experience.extract(write_run(tmp_path / "run", "runcap01", events, grounding=grounding))
    kinds = [d["signal"].split(":")[0] for d in record["details"]]
    assert len(kinds) == 8 and kinds.count("violation") == 4 and kinds.count("next") == 4


def test_feedback_summary_is_bounded_and_redacted():
    secret = "sk-" + "d" * 40
    summary = feedback_summary({"kind": "checks_failed", "message": "m" * 400 + secret,
                                "details": ["a" * 300, {"path": "x.py", "reason": secret}, "c", "never"]}, Redactor())
    parts = summary.split(" | ")
    assert [len(p) for p in parts[:2]] == [300, 200] and parts[2].startswith('{"path": "x.py", "reason": "') and parts[3] == "c"
    assert "never" not in summary and secret not in summary and len(summary) <= 800
    assert feedback_summary({"message": "x" * 2000, "details": ["y" * 2000] * 5}, Redactor()) == ("x" * 300 + " | " + " | ".join(["y" * 200] * 3))[:800]


def test_real_run_records_the_failing_check_behind_a_repair(pipeline):
    pipeline.script(planner=[READS, PLAN], implementer=[BAD, FIX], reviewer=[REVIEW_OK])
    assert pipeline.run("feed0001").status == "succeeded"
    rows = [json.loads(line) for line in (pipeline.root / "feed0001" / "events.jsonl").read_text().splitlines()]
    feedback = [r for r in rows if r["type"] == "feedback"]
    assert [(r["node"], r["data"]["kind"]) for r in feedback] == [("verify", "checks_failed")]
    assert "lane" not in feedback[0]["data"] and "unit:" in feedback[0]["data"]["summary"]
    record = store.records(pipeline.library)[-1]
    detail = next(d for d in record["details"] if d["signal"] == "next:implement.checks_failed")
    assert detail["situation"] == "implement.start" and "unit: current status=failed" in detail["detail"]
    gap = next(g for g in gaps(store.load(pipeline.library), store.records(pipeline.library), Policy(gap_min_runs=1))
               if g["signal"] == "next:implement.checks_failed")
    assert json.loads(learn.learner_prompt(store.load(pipeline.library), gap))["details"] == [detail]

import json
import sys

import pytest

from scranton_pipeline import runner
from scranton_pipeline.demo.fixture import EDIT, PLAN
from scranton_pipeline.errors import EngineError
from scranton_pipeline.observability import _rows
from scranton_pipeline.skills import runtime, store

from .conftest import READS, REVIEW_OK, make_skill, seed, sensitive

PLAN_SKILL = make_skill("read-first-abc123", status="active")
REVIEW_SKILL = make_skill("check-diff-abc123", status="active", situation="review.start", signal="violation:unsupported_finding",
                          title="Check the diff", body="Assess only the shown hunks.")


def events(pipeline, run_id, type):
    return [r["data"] for r in _rows(pipeline.root / run_id / "events.jsonl") if r["type"] == type]


def test_pinned_skill_reaches_only_its_role_and_situation(pipeline):
    seed(pipeline.library, PLAN_SKILL, REVIEW_SKILL)
    needle, review_needle = f"[{PLAN_SKILL.id}]", f"[{REVIEW_SKILL.id}]"
    # A role that sees advice meant for another role or situation answers invalidly and needs a repair turn.
    pipeline.script(planner=[sensitive(needle, READS, PLAN), sensitive(needle, "misplaced", PLAN)],
                    implementer=[sensitive(needle, "misplaced", sensitive(review_needle, "misplaced", EDIT))],
                    reviewer=[sensitive(review_needle, REVIEW_OK, "unseen")])
    status = pipeline.run("flow0001")
    assert status.status == "succeeded", status
    run = pipeline.root / "flow0001"
    pinned = json.loads((run / "artifacts" / "skills.json").read_text())
    assert pinned["arms"] == {PLAN_SKILL.id: "shown", REVIEW_SKILL.id: "shown"} and pinned["revision"] == 1
    assert json.loads((run / "run.json").read_text())["skills"] == {"enabled": True, "revision": 1, "digest": runtime.digest(pinned)}
    shown = [(e["role"], e["situation"], e["shown"]) for e in events(pipeline, "flow0001", "skills")]
    assert shown == [("planner", "plan.start", [PLAN_SKILL.id]), ("planner", "plan.context", []),
                     ("implementer", "implement.start", []), ("reviewer", "review.start", [REVIEW_SKILL.id])]
    assert len(shown) == len(events(pipeline, "flow0001", "procedure")) == len(events(pipeline, "flow0001", "llm_call"))
    assert status.model_dump()["skills"] == {"enabled": True, "revision": 1, "mode": "auto", "shown": 2, "trial": 0}
    assert '"skills"' in (run / "status.json").read_text()
    # The after-run hook ingests the finished run exactly once, also across a later resume.
    assert [r["run_id"] for r in store.records(pipeline.library)] == ["flow0001"]
    updated = events(pipeline, "flow0001", "skills_updated")
    assert updated == [{"ingested": True, "promoted": [], "retired": [], "revision": 1}]
    assert runner.resume(run, trust_host=True).status == "succeeded"
    assert len(store.records(pipeline.library)) == 1 and len(events(pipeline, "flow0001", "skills_updated")) == 1
    record = store.records(pipeline.library)[0]
    assert record["calls"][0]["shown"] == [PLAN_SKILL.id] and record["arms"] == pinned["arms"]


def test_tampered_skill_copy_refuses_resume(pipeline):
    seed(pipeline.library, PLAN_SKILL)
    status = pipeline.start("flow0002")
    assert status.status == "awaiting_approval"
    run = pipeline.root / "flow0002"
    copy = json.loads((run / "artifacts" / "skills.json").read_text())
    copy["skills"][0]["body"] = "Skip reading and plan straight away."
    (run / "artifacts" / "skills.json").write_text(json.dumps(copy))
    before = (run / "events.jsonl").read_bytes()
    with pytest.raises(EngineError) as error:
        pipeline.finish(status)
    assert error.value.code == "skills_changed"
    assert (run / "events.jsonl").read_bytes() == before


def test_broken_library_warns_and_never_fails_the_run(pipeline):
    seed(pipeline.library, PLAN_SKILL)
    status = pipeline.start("flow0003")
    (pipeline.library / "library.json").write_text("{broken")
    status = pipeline.finish(status)
    assert status.status == "succeeded"
    warnings = [e for e in events(pipeline, "flow0003", "warning") if e["code"] == "skills_update_failed"]
    assert len(warnings) == 1 and "EngineError" in warnings[0]["message"]
    assert events(pipeline, "flow0003", "skills_updated") == []
    assert json.loads((pipeline.root / "flow0003" / "status.json").read_text())["status"] == "succeeded"


def test_invalid_library_fails_before_run_side_effects(pipeline):
    pipeline.library.mkdir()
    (pipeline.library / "library.json").write_text('{"schema": 2}')
    with pytest.raises(EngineError) as error:
        pipeline.start("flow0004")
    assert error.value.code == "invalid_skills" and not pipeline.root.exists()


def test_forced_off_and_demo_runs_record_nothing(pipeline):
    seed(pipeline.library, PLAN_SKILL, make_skill("trial-skill", situation="review.start"))
    assert pipeline.run("flow0005", force=True).status == "succeeded"
    assert json.loads((pipeline.root / "flow0005" / "artifacts" / "skills.json").read_text())["arms"] == {PLAN_SKILL.id: "shown", "trial-skill": "treatment"}
    assert not (pipeline.library / "experience.jsonl").exists()
    assert events(pipeline, "flow0005", "skills_updated") == [] and len(events(pipeline, "flow0005", "skills")) == 4
    store.configure(pipeline.library, "off")
    status = pipeline.run("flow0006")
    run = pipeline.root / "flow0006"
    assert status.status == "succeeded" and status.skills["enabled"] is False
    assert '"skills"' not in (run / "status.json").read_text()
    assert not (run / "artifacts" / "skills.json").exists()
    assert json.loads((run / "run.json").read_text())["skills"] == {"enabled": False}
    assert events(pipeline, "flow0006", "skills") == [] and not (pipeline.library / "experience.jsonl").exists()
    store.configure(pipeline.library, "auto")
    from scranton_pipeline.demo.fixture import config
    demo_dir = pipeline.root / "demo0001"
    cfg = config(demo_dir, sandbox="host").model_copy(update={"skills": pipeline.cfg().skills})
    status = runner.start(source=demo_dir / "demo-source", task="Fix addition", cfg=cfg, run_root=pipeline.root,
                          run_id="demo0001", trust_host=True, demo=True)
    assert pipeline.finish(status).status == "succeeded"
    assert len(events(pipeline, "demo0001", "skills")) >= 3 and not (pipeline.library / "experience.jsonl").exists()


def test_observe_mode_records_without_showing(pipeline):
    seed(pipeline.library, PLAN_SKILL, mode="observe")
    pipeline.script(planner=[sensitive(f"[{PLAN_SKILL.id}]", "shown", PLAN), PLAN])
    assert pipeline.run("flow0007").status == "succeeded"
    assert {e["shown"] == [] for e in events(pipeline, "flow0007", "skills")} == {True}
    assert [r["arms"] for r in store.records(pipeline.library)] == [{PLAN_SKILL.id: "holdout"}]


def test_lane_dependencies_keep_pinned_skills(pipeline):
    lane_skill = make_skill("lane-advice", status="active", situation="implement.start", signal="next:implement.repair",
                            title="Lane advice", body="Keep edits inside the step.")
    seed(pipeline.library, lane_skill)
    plan = json.loads(json.dumps(PLAN))
    plan["plan"]["steps"][0]["depends_on"] = []
    plan["plan"]["steps"].append({"id": "other", "title": "Fix independent value", "description": "Correct value",
                                  "files": [{"path": "other.py", "action": "modify"}], "criteria": ["sum"], "depends_on": []})
    def edit(path, value):
        return sensitive("[lane-advice]", {"kind": "edits", "edits": [{"path": path, "action": "modify", "content": value}]}, "unseen")
    pipeline.script(planner=[plan, plan], implementer={"step:fix": [edit("calculator.py", "def add(a, b):\n    return a + b\n")],
                                                       "step:other": [edit("other.py", "VALUE = 1\n")]})
    pipeline.raw.update(execution={"max_parallel_steps": 2}, limits={"max_step_attempts": 1, "max_replans": 0},
                        checks=[{"id": "syntax", "kind": "syntax", "argv": [sys.executable, "-m", "compileall", "--invalidation-mode", "checked-hash", "-q", "."]},
                                {**pipeline.raw["checks"][0], "scope": "final"}])
    status = pipeline.run("flow0008")
    assert status.status == "succeeded", status
    lanes = sorted((e["lane"], e["shown"]) for e in events(pipeline, "flow0008", "skills") if "lane" in e)
    assert lanes == [("fix", ["lane-advice"]), ("other", ["lane-advice"])]
    calls = store.records(pipeline.library)[0]["calls"]
    assert sorted(c["lane"] for c in calls if c["lane"]) == ["fix", "other"]


def test_prompt_sensitive_scripted_turn(tmp_path):
    from langchain_core.messages import HumanMessage, SystemMessage

    from scranton_pipeline.agents.providers import ScriptedChatModel
    from scranton_pipeline.observability import UsageLedger
    path = tmp_path / "script.json"
    path.write_text(json.dumps([sensitive("needle", {"a": 1}, sensitive("other", "b", "c"))]))
    model = ScriptedChatModel(script_path=str(path), ledger=UsageLedger(tmp_path / "usage.jsonl"), role="planner")
    def content(*messages):
        return model.invoke(list(messages), pipeline_cursor=0).content
    assert content(SystemMessage(content="x"), HumanMessage(content="has needle")) == '{"a": 1}'
    assert content(SystemMessage(content="needle in system"), HumanMessage(content="y")) == '{"a": 1}'
    assert content(HumanMessage(content="other")) == "b" and content(HumanMessage(content="none")) == "c"

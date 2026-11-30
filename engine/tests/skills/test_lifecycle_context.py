"""End to end: real scripted runs teach the planner a skill that removes the implementer's context round."""
import json
import time

from scranton_pipeline.demo.fixture import EDIT, PLAN
from scranton_pipeline.observability import _rows
from scranton_pipeline.skills import learn, store

from .conftest import REVIEW_OK, sensitive
from .test_lifecycle import mean, split_ids

IMPL = "next:implement.context"
# The implementer asks for the test file unless its step evidence already holds it (the step listed it in context_files).
TEST_TEXT = "assertEqual(add(2, 3), 5)"
ASK = {"kind": "need_context", "context_requests": [{"kind": "read", "path": "test_calculator.py"}]}
READ_BOTH = {"kind": "need_context", "context_requests": [{"kind": "read", "path": "calculator.py"}, {"kind": "read", "path": "test_calculator.py"}]}
LISTED = json.loads(json.dumps(PLAN))
LISTED["plan"]["steps"][0]["context_files"] = ["test_calculator.py"]
NEEDLE = "List every file the implementer must read"
SKILL = {"action": "create", "situation": "plan.context", "title": "List the files a step needs",
         "body": f"{NEEDLE}, including the tests that check the step, in that step's context_files.",
         "rationale": "Implementers spend a call asking for files the plan could have listed."}
NONE = {"action": "none", "rationale": "No detail names what was asked for."}


def test_planner_skill_removes_the_implementer_context_round(pipeline, tmp_path):
    started = time.monotonic()
    library = pipeline.library
    # The planner's first call reads; the call that returns the plan (plan.context) lists the test file only when the
    # learned skill is in its prompt.
    pipeline.script(planner=[READ_BOTH, sensitive(NEEDLE, LISTED, PLAN)],
                    implementer=[sensitive(TEST_TEXT, EDIT, ASK), EDIT], reviewer=[REVIEW_OK])
    # The learner proposes the skill only when the gap's details name the file the implementer asked for.
    script = tmp_path / "learner.json"
    script.write_text(json.dumps([sensitive("read test_calculator.py", SKILL, NONE)]))

    def records():
        return store.records(library)

    def run(run_id):
        status = pipeline.run(run_id)
        assert status.status == "succeeded", status
        return status

    def calls(row, situation):
        return [c for c in row["calls"] if c["situation"] == situation]

    # 1. Baseline: every implementer asks once more, and the third run raises the gap with what was asked.
    for index, run_id in enumerate(("base0001", "base0002", "base0003")):
        run(run_id)
        result = learn.run_learning(library, script=script, pack="core")
        if index < 2:
            assert result["gaps"] == [] and result["skipped"] == "no gap"
    before = records()
    assert all(calls(r, "plan.context")[0]["signals"] == [] for r in before)
    assert all(calls(r, "implement.start")[0]["signals"] == [IMPL] and len(calls(r, "implement.context")) == 1 for r in before)
    gap = result["gaps"][0]
    assert (gap["kind"], gap["situation"], gap["signal"], gap["runs"], gap["hits"]) == ("create", "implement.start", IMPL, 3, 3)
    assert {d["detail"] for d in gap["details"]} == {"read test_calculator.py [step 1 of 1; planner had read 1 of 1]"}
    assert result["gate"] == {"rollouts": 2, "kept": None} and result["rejected"] == []
    skill_id = result["admitted"][0]
    skill = store.load(library).get(skill_id)
    # Shown where the learner chose, measured where Python measured the gap.
    assert (skill.status, skill.situation, skill.measured_in, skill.signal) == ("trial", "plan.context", "implement.start", IMPL)

    # 2. Randomised trial under the default policy; the after-run hook decides at the look after ten opportunities.
    treated, control, order = split_ids(skill_id, "ctxa", 5)
    promoted_at = None
    for number, run_id in enumerate(order, 1):
        run(run_id)
        update = next(r["data"] for r in _rows(pipeline.root / run_id / "events.jsonl") if r["type"] == "skills_updated")
        if update["promoted"]:
            promoted_at = promoted_at or number
    assert promoted_at == 10
    by_id = {r["run_id"]: r for r in records()}
    for run_id in treated:
        row = by_id[run_id]
        assert row["arms"] == {skill_id: "treatment"} and calls(row, "plan.context")[0]["shown"] == [skill_id]
        assert calls(row, "implement.start")[0]["signals"] == [] and calls(row, "implement.context") == []
        assert calls(row, "implement.start")[0]["shown"] == []
    for run_id in control:
        row = by_id[run_id]
        assert row["arms"] == {skill_id: "control"} and calls(row, "implement.start")[0]["signals"] == [IMPL]
    llm_t = {by_id[r]["llm_calls"] for r in treated}
    llm_c = {by_id[r]["llm_calls"] for r in control}
    assert len(llm_t) == len(llm_c) == 1 and llm_t.pop() == llm_c.pop() - 1
    skill = store.load(library).get(skill_id)
    assert skill.status == "active" and skill.reason == "better"
    promotion = next(r for r in store.journal(library) if r["action"] == "promote" and r["skill"] == skill_id)
    evidence = promotion["evidence"]
    assert evidence["treatment"] == {"n": 5, "clean": 5, "ok": 5} and evidence["control"] == {"n": 5, "clean": 0, "ok": 5}
    assert evidence["p_better"] >= 0.95 and evidence["looked"] == 10

    # 3. After promotion the skill is shown (hold-out is 0 here) and runs need one model call fewer than before it.
    for run_id in ("aftr0001", "aftr0002", "aftr0003"):
        run(run_id)
    after = records()[-3:]
    assert all(r["arms"] == {skill_id: "shown"} and calls(r, "implement.context") == [] for r in after)
    measured = {"before": mean(r["llm_calls"] for r in before), "after": mean(r["llm_calls"] for r in after)}
    assert measured["after"] == measured["before"] - 1
    assert len(_rows(library / "usage.jsonl")) == 1

    summary = {"stages": {"baseline": len(before), "trial": promoted_at, "after": len(after)},
               "promotion": evidence, "llm_calls": measured,
               "arm_llm_calls": {"treatment": by_id[treated[0]]["llm_calls"], "control": by_id[control[0]]["llm_calls"]},
               "seconds": round(time.monotonic() - started, 1)}
    (tmp_path / "lifecycle-context.json").write_text(json.dumps(summary, indent=2))

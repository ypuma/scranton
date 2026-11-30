"""Real scripted pipeline runs feed the after-run hook until a trial skill is promoted by evidence."""
from itertools import chain

from scranton_pipeline.demo.fixture import PLAN
from scranton_pipeline.observability import _rows
from scranton_pipeline.skills import runtime, store

from .conftest import READS, make_skill, seed, sensitive

SKILL = make_skill("read-first-abc123", title="Read before planning", body="Request reads of every file you plan to modify.")


def test_trial_skill_is_promoted_from_real_run_directories(pipeline):
    seed(pipeline.library, SKILL)
    # The scripted planner reads first only when the skill is in its prompt; otherwise it plans blind,
    # violates unseen_target and needs a repair turn.
    pipeline.script(planner=[sensitive(f"[{SKILL.id}]", READS, PLAN), PLAN])
    candidates = [f"trial{i:04d}" for i in range(200)]
    treated = [r for r in candidates if runtime.unit(r, SKILL.id, "trial") < 0.5][:5]
    control = [r for r in candidates if runtime.unit(r, SKILL.id, "trial") >= 0.5][:5]
    updates = []
    for run_id in chain.from_iterable(zip(treated, control, strict=True)):
        assert pipeline.run(run_id).status == "succeeded"
        updates.append([r["data"] for r in _rows(pipeline.root / run_id / "events.jsonl") if r["type"] == "skills_updated"])
    assert all(len(u) == 1 and u[0]["ingested"] for u in updates)
    assert [u[0]["promoted"] for u in updates] == [[]] * 9 + [[SKILL.id]]
    records = {r["run_id"]: r for r in store.records(pipeline.library)}
    assert set(records) == {*treated, *control}

    def planning(run_id):
        return [c for c in records[run_id]["calls"] if c["role"] == "planner"]
    for run_id in treated:
        assert records[run_id]["arms"] == {SKILL.id: "treatment"}
        assert [(c["situation"], c["signals"], c["shown"]) for c in planning(run_id)] == [("plan.start", [], [SKILL.id]), ("plan.context", [], [])]
    for run_id in control:
        assert records[run_id]["arms"] == {SKILL.id: "control"}
        assert [(c["situation"], c["signals"], c["shown"]) for c in planning(run_id)] == [
            ("plan.start", ["next:plan.repair", "violation:unseen_target"], []), ("plan.repair", [], [])]
        assert records[run_id]["details"][0]["signal"] == "violation:unseen_target"
    assert sum(records[r]["violation_rate"] for r in treated) == 0 < min(records[r]["violation_rate"] for r in control)
    promoted = store.load(pipeline.library).get(SKILL.id)
    assert promoted.status == "active" and promoted.reason == "better"
    assert promoted.evidence["treatment"] == {"n": 5, "clean": 5, "ok": 5} and promoted.evidence["control"] == {"n": 5, "clean": 0, "ok": 5}
    assert promoted.evidence["p_better"] >= 0.9
    row = store.journal(pipeline.library)[-1]
    assert (row["action"], row["skill"], row["by"], row["revision"]) == ("promote", SKILL.id, "assess", 2)
    # Promoted advice is shown to the next run (holdout is 0 here), which then plans cleanly.
    assert pipeline.run("after0001").status == "succeeded"
    after = store.records(pipeline.library)[-1]
    assert after["arms"] == {SKILL.id: "shown"} and after["revision"] == 2
    assert after["calls"][0]["shown"] == [SKILL.id] and after["calls"][0]["signals"] == []

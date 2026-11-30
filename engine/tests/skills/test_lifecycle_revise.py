"""End to end: real scripted pipeline runs revise an ineffective active skill and merge a crowded situation."""
import json

from scranton_pipeline.demo.fixture import PLAN
from scranton_pipeline.observability import _rows
from scranton_pipeline.skills import learn, runtime, store
from scranton_pipeline.skills.assess import Policy, hit

from .conftest import READS, make_skill, seed, sensitive
from .test_lifecycle import split_ids

SIGNAL = "violation:unseen_target"
REPAIR = "next:plan.repair"
# The scripted planner reads before planning only when this phrase is in its prompt; otherwise it plans blind,
# violates unseen_target and needs the repair turn (three planner calls instead of two).
NEEDLE = "Survey every file"
PLANNER = [sensitive(NEEDLE, READS, PLAN), sensitive("unseen_target", READS, PLAN), PLAN]
OLD = make_skill("plan-carefully-a1b2c3", status="active", title="Plan carefully",
                 body="Think about the change before you return a plan.")
# Consolidation trials use this small policy through explicit learn() calls (the after-run hook keeps the default one,
# which cannot decide in fewer than ten opportunities): a look every 2 opportunities, at least 3 per arm, the trial
# closes at 8. cooldown=0 lets the cycle after a rejected proposal ask again without ten more runs.
SMALL = Policy(max_trial=8, look_every=2, min_arm=3, cooldown=0)


def proposal(action, supersedes, title, body):
    return {"action": action, "supersedes": supersedes, "title": title, "body": body, "rationale": "Measured gap in this situation."}


def plan_shown(pipeline, run_id):
    return [e["shown"] for e in (r["data"] for r in _rows(pipeline.root / run_id / "events.jsonl") if r["type"] == "skills")
            if e["situation"] == "plan.start"]


def by_id(library):
    return {r["run_id"]: r for r in store.records(library)}


def run(pipeline, run_id, **skills):
    status = pipeline.run(run_id, **skills)
    assert status.status == "succeeded", status
    return status


def journal_row(library, action, skill):
    return next(r for r in store.journal(library) if r["action"] == action and r.get("skill") == skill)


def test_revise_replaces_an_ineffective_active_skill(pipeline, tmp_path):
    library = pipeline.library
    seed(library, OLD)
    pipeline.script(planner=PLANNER)
    script = tmp_path / "learner.json"
    unsuperseding = proposal("revise", [], "Survey files first", f"{NEEDLE} you intend to modify with read requests.")
    revised = proposal("revise", [OLD.id], "Survey before planning",
                       f"{NEEDLE} you intend to modify with read requests before the first plan.")
    script.write_text(json.dumps([unsuperseding, revised]))

    # 1. Runs in which the old skill was held out violate too, but they are not evidence against it.
    holdout = [r for r in (f"hold{i:04d}" for i in range(100)) if runtime.unit(r, OLD.id, "holdout") < 0.5][:2]
    for run_id in holdout:
        run(pipeline, run_id, holdout_fraction=0.5)
    for run_id in ("base0001", "base0002"):
        run(pipeline, run_id)
    records = by_id(library)
    assert [records[r]["arms"] for r in holdout] == [{OLD.id: "holdout"}] * 2
    assert all(hit(r, "plan.start", SIGNAL) for r in records.values())
    assert [s for r in ("base0001", "base0002") for s in plan_shown(pipeline, r)] == [[OLD.id]] * 2
    # Four violating runs, but only two with the old skill shown: below the three a gap needs.
    assert learn.learn(library)["gaps"] == []

    run(pipeline, "base0003")
    result = learn.run_learning(library, script=script, pack="none")
    shown = [r for r in store.records(library) if r["arms"][OLD.id] == "shown"]
    gap = result["gaps"][0]
    assert (gap["kind"], gap["skill"], gap["situation"], gap["signal"]) == ("revise", OLD.id, "plan.start", SIGNAL)
    assert (gap["runs"], gap["hits"]) == (len(shown), sum(hit(r, "plan.start", SIGNAL) for r in shown)) == (3, 3)
    assert gap["contrast"]["hit"]["mean_llm_calls"] == sum(r["llm_calls"] for r in shown) / 3
    # A revise proposal must supersede the skill it revises.
    assert result["admitted"] == [] and [r["reason"] for r in result["rejected"]] == ["supersedes"]
    assert [s.status for s in store.load(library).skills] == ["active"]
    # The rejection cools the revise target down; the follow-on next:plan.repair signal is a separate target.
    assert [g["kind"] for g in learn.learn(library)["gaps"] if g["signal"] == SIGNAL] == []

    result = learn.run_learning(library, script=script, pack="core", policy=Policy(cooldown=0))
    assert result["gate"] == {"rollouts": 2, "kept": None} and result["rejected"] == []
    assert (result["gaps"][0]["kind"], result["gaps"][0]["runs"], result["gaps"][0]["hits"]) == ("revise", 3, 3)
    new = result["admitted"][0]
    skill = store.load(library).get(new)
    assert (skill.status, skill.goal, skill.signal, skill.supersedes) == ("trial", "improve", SIGNAL, [OLD.id])
    assert skill.origin.gap["kind"] == "revise"

    # 2. Trial: treatment suppresses the old skill and shows only the new one; control shows only the old one.
    treated, control, order = split_ids(new, "revise", 5)
    promoted_at = None
    for number, run_id in enumerate(order, 1):
        run(pipeline, run_id)
        update = next(r["data"] for r in _rows(pipeline.root / run_id / "events.jsonl") if r["type"] == "skills_updated")
        promoted_at = promoted_at or (number if update["promoted"] else None)
    records = by_id(library)
    for run_id in treated:
        assert records[run_id]["arms"] == {new: "treatment", OLD.id: "suppressed"}
        assert plan_shown(pipeline, run_id) == [[new]] and not hit(records[run_id], "plan.start", SIGNAL)
    for run_id in control:
        assert records[run_id]["arms"] == {new: "control", OLD.id: "shown"}
        assert plan_shown(pipeline, run_id) == [[OLD.id]] and hit(records[run_id], "plan.start", SIGNAL)
    assert promoted_at == len(order) == 10
    current = store.load(library)
    assert (current.get(new).status, current.get(new).reason) == ("active", "better")
    assert (current.get(OLD.id).status, current.get(OLD.id).reason) == ("retired", f"superseded_by:{new}")
    promotion = journal_row(library, "promote", new)["evidence"]
    assert promotion["treatment"] == {"n": 5, "clean": 5, "ok": 5} and promotion["control"] == {"n": 5, "clean": 0, "ok": 5}
    assert promotion["p_better"] >= 0.95 and promotion["looked"] == 10
    assert journal_row(library, "retire", OLD.id)["revision"] == journal_row(library, "promote", new)["revision"]

    # 3. Later runs show only the revised skill and are clean.
    for run_id in ("after0001", "after0002"):
        run(pipeline, run_id)
        assert by_id(library)[run_id]["arms"] == {new: "shown"} and plan_shown(pipeline, run_id) == [[new]]
        assert not hit(by_id(library)[run_id], "plan.start", SIGNAL)
    calls = {arm: [records[r]["llm_calls"] for r in runs] for arm, runs in (("treated", treated), ("control", control))}
    assert max(calls["treated"]) < min(calls["control"])
    assert [g for g in learn.learn(library)["gaps"] if g["situation"] == "plan.start"] == []


MEMBERS = [
    make_skill("survey-files-b2c3d4", status="active", signal=REPAIR, title="Survey files",
               body=f"{NEEDLE} you will change with read requests."),
    make_skill("name-criteria-c3d4e5", status="active", title="Name criteria", body="Give every step a measurable criterion."),
    make_skill("keep-steps-small-d4e5f6", status="active", signal="violation:unknown_check", title="Keep steps small", body="Prefer several small steps over one."),
    make_skill("cite-checks-e5f6a7", status="active", signal="fail:plan_invalid", title="Cite checks", body="Name the check that verifies each criterion."),
]
LOCKED = make_skill("respect-style-f6a7b8", status="active", title="Respect style", body="Follow the repository's existing style.")


def crowded(pipeline):
    """Five active plan.start skills (one human-locked), so four unlocked ones raise a consolidation gap."""
    library = pipeline.library
    seed(library, MEMBERS[0])
    # The survey skill has seen two more runs than the others: it is the best-evidenced member.
    for run_id in ("base0001", "base0002"):
        run(pipeline, run_id)
    seq = store.experience_seq(library)
    seed(library, *(m.model_copy(update={"changed_at": seq}) for m in [*MEMBERS[1:], LOCKED]))
    store.lock(library, LOCKED.id)
    for run_id in ("base0003", "base0004"):
        run(pipeline, run_id)
    assert all(not hit(r, "plan.start", SIGNAL) and not hit(r, "plan.start", REPAIR) for r in store.records(library))
    return [m.id for m in MEMBERS]


def test_consolidation_merges_members_and_keeps_the_locked_skill(pipeline, tmp_path):
    library = pipeline.library
    pipeline.script(planner=PLANNER)
    members = crowded(pipeline)
    script = tmp_path / "learner.json"
    merged_body = f"{NEEDLE} you will change with read requests; give each small step a criterion and its check."
    script.write_text(json.dumps([
        proposal("merge", [members[0], members[1], LOCKED.id], "Plan from evidence", merged_body),
        proposal("merge", members, "Plan from evidence", merged_body),
    ]))

    result = learn.run_learning(library, script=script, pack="none", policy=SMALL)
    gap = result["gaps"][0]
    assert gap["kind"] == "consolidate" and sorted(gap["skills"]) == sorted(members) and LOCKED.id not in gap["skills"]
    # Naming the locked skill is rejected.
    assert result["admitted"] == [] and [r["reason"] for r in result["rejected"]] == ["supersedes"]

    result = learn.run_learning(library, script=script, pack="none", policy=SMALL)
    merged = result["admitted"][0]
    current = store.load(library)
    skill = current.get(merged)
    evidenced = max((current.get(m) for m in members), key=lambda s: s.evidence["treatment"]["n"])
    assert evidenced.id == members[0] and evidenced.evidence["treatment"]["n"] == 4
    assert sorted(current.get(m).evidence["treatment"]["n"] for m in members) == [2, 2, 2, 4]
    assert (skill.status, skill.goal, skill.signal, skill.supersedes) == ("trial", "consolidate", evidenced.signal, members)

    treated, control, order = split_ids(merged, "merge", 4)
    for run_id in order:
        run(pipeline, run_id)
    records = by_id(library)
    for run_id in treated:
        assert records[run_id]["arms"] == {merged: "treatment", LOCKED.id: "shown", **dict.fromkeys(members, "suppressed")}
        assert [sorted(s) for s in plan_shown(pipeline, run_id)] == [sorted([LOCKED.id, merged])]
    for run_id in control:
        assert records[run_id]["arms"] == {merged: "control", LOCKED.id: "shown", **dict.fromkeys(members, "shown")}
        assert [sorted(s) for s in plan_shown(pipeline, run_id)] == [sorted([LOCKED.id, *members])]
    assert all(not hit(records[r], "plan.start", REPAIR) for r in order)

    # Equal clean rates: not better, not worse, so the trial runs to its close and is promoted on non-inferiority.
    result = learn.learn(library, policy=SMALL)
    assert result["promoted"] == [merged] and sorted(result["retired"]) == sorted(members)
    current = store.load(library)
    assert (current.get(merged).status, current.get(merged).reason) == ("active", "noninferior")
    ev = current.get(merged).evidence
    assert ev["looked"] == SMALL.max_trial and ev["treatment"]["clean"] == ev["treatment"]["n"] == ev["control"]["clean"] == 4
    assert ev["p_better"] == 0.5 and ev["p_better"] >= SMALL.noninferior
    assert all((current.get(m).status, current.get(m).reason) == ("retired", f"superseded_by:{merged}") for m in members)
    assert (current.get(LOCKED.id).status, current.get(LOCKED.id).locked) == ("active", True)
    active = [s for s in current.skills if s.status == "active" and s.situation == "plan.start"]
    assert sorted(runtime.render(active, SMALL.max_bytes)[1]) == sorted(s.id for s in active) == sorted([LOCKED.id, merged])
    assert [g for g in result["gaps"] if g["kind"] == "consolidate"] == []

    run(pipeline, "post0001")
    assert by_id(library)["post0001"]["arms"] == {merged: "shown", LOCKED.id: "shown"}
    assert [sorted(s) for s in plan_shown(pipeline, "post0001")] == [sorted([LOCKED.id, merged])]
    assert not hit(by_id(library)["post0001"], "plan.start", SIGNAL)


def test_consolidation_that_is_worse_than_its_members_is_retired(pipeline, tmp_path):
    library = pipeline.library
    blind = "Plan straight from the task"
    # The planner plans blind whenever the merged text is in its prompt, even though it also names the survey.
    pipeline.script(planner=[sensitive(blind, PLAN, PLANNER[0]), *PLANNER[1:]])
    members = crowded(pipeline)
    script = tmp_path / "learner.json"
    script.write_text(json.dumps([proposal("merge", members, "Plan quickly", f"{blind}; {NEEDLE} only when unsure.")]))
    merged = learn.run_learning(library, script=script, pack="none", policy=SMALL)["admitted"][0]
    assert store.load(library).get(merged).goal == "consolidate"

    treated, control, order = split_ids(merged, "worse", 3)
    for run_id in order:
        run(pipeline, run_id)
    records = by_id(library)
    assert all(hit(records[r], "plan.start", REPAIR) for r in treated)
    assert not any(hit(records[r], "plan.start", REPAIR) for r in control)
    result = learn.learn(library, policy=SMALL)
    assert result["promoted"] == [] and result["retired"] == [merged]
    current = store.load(library)
    ev = current.get(merged).evidence
    assert (current.get(merged).status, current.get(merged).reason) == ("retired", "worse")
    assert ev["looked"] == len(order) and (ev["treatment"]["clean"], ev["control"]["clean"]) == (0, 3)
    assert ev["p_better"] <= SMALL.reject
    assert all(current.get(m).status == "active" for m in [*members, LOCKED.id])
    assert not any(r["action"] == "promote" for r in store.journal(library))

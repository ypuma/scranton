"""Situations taken by a trial skill, and rejections that say nothing about the skill (library caps)."""
import json

from scranton_pipeline.skills import assess, learn, store
from scranton_pipeline.skills.assess import Policy

from .conftest import make_skill, seed
from .test_learn import GOOD, open_gap, proposal, rejected_rows
from .test_learn import failing_runs as runs

GAP = "implement.context"
SIGNAL = "next:implement.context"
TAKEN_RULE = "A situation marked taken already has a skill on trial"
# A trial skill shown at plan.context but measured elsewhere, so the implement.context gap stays open.
PLANNER_TRIAL = make_skill("plan-trial-abc123", situation="plan.context", measured_in="plan.start", body="Planner advice on trial.")


def failing_runs(library, **kw):
    return runs(library, situation=GAP, signal=SIGNAL, **kw)


def library_with_gap(tmp_path, *skills, name="lib"):
    library = tmp_path / name
    seed(library, *skills)
    failing_runs(library)
    return library, open_gap(library)


def taken(prompt):
    return {s["id"]: s["taken"] for s in prompt["situations"] if "taken" in s}


def test_situations_with_a_trial_skill_are_marked_taken(tmp_path):
    library, gap = library_with_gap(tmp_path, PLANNER_TRIAL,
                                    make_skill("held-skill-abc123", status="proposed", situation="review.start", body="Held advice."))
    prompt = json.loads(learn.learner_prompt(store.load(library), gap))
    # A proposed skill holds its shown situation like a trial: approving a second one there would break the caps.
    assert taken(prompt) == {"plan.context": True, "review.start": True}
    assert sum(TAKEN_RULE in r for r in prompt["rules"]) == 1
    plain, plain_gap = library_with_gap(tmp_path, name="plain")
    free = json.loads(learn.learner_prompt(store.load(plain), plain_gap))
    assert taken(free) == {} and len(free["situations"]) == len(prompt["situations"])
    assert [{k: v for k, v in s.items() if k != "taken"} for s in prompt["situations"]] == free["situations"]


def test_a_library_caps_rejection_does_not_block_the_same_body_later(tmp_path):
    library, gap = library_with_gap(tmp_path, PLANNER_TRIAL)
    shown_there = proposal(situation="plan.context")
    row = learn.admit(library, gap, shown_there, None)["rejected"]
    assert row["reason"] == "library_caps" and "plan.context" in row["diagnostics"][0]
    store.disable(library, PLANNER_TRIAL.id)
    outcome = learn.admit(library, gap, shown_there, None)
    assert outcome.get("status") == "trial", outcome
    assert store.load(library).get(outcome["admitted"]).situation == "plan.context"


def test_judging_rejections_still_block_the_same_body(tmp_path):
    for reason, first, gate in (("text_rules", proposal(rationale="Cite E-0123456789abc as proof"), None),
                                ("gate_failed", proposal(), lambda current, candidate: (False, ["regressed"]))):
        library, gap = library_with_gap(tmp_path, name=reason)
        assert learn.admit(library, gap, first, gate)["rejected"]["reason"] == reason
        assert learn.admit(library, gap, proposal(), None)["rejected"]["reason"] == "duplicate", reason


def test_learner_memory_omits_library_caps_rejections(tmp_path):
    library, gap = library_with_gap(tmp_path, PLANNER_TRIAL)
    assert learn.admit(library, gap, proposal(situation="plan.context"), None)["rejected"]["reason"] == "library_caps"
    learn._reject(library, gap, proposal(body="Judged advice."), "gate_failed", ["regressed"])
    prompt = json.loads(learn.learner_prompt(store.load(library), gap, rejected_rows(library)))
    assert [(m["source"], m["reason"], m["body"]) for m in prompt["memory"]] == [("rejected", "gate_failed", "Judged advice.")]
    assert GOOD["body"] not in json.dumps(prompt["memory"])


def test_a_library_caps_rejection_still_cools_the_gap_down(tmp_path):
    library, gap = library_with_gap(tmp_path, PLANNER_TRIAL)
    assert learn.admit(library, gap, proposal(situation="plan.context"), None)["rejected"]["reason"] == "library_caps"
    policy = Policy(cooldown=3)

    def open_targets():
        return [g for g in assess.gaps(store.load(library), store.records(library), policy, rejected_rows(library))
                if (g["situation"], g["signal"]) == (GAP, SIGNAL)]
    assert open_targets() == []
    failing_runs(library, n=2, hits=2, start=7)
    assert open_targets() == []
    failing_runs(library, n=1, hits=1, start=9)
    assert len(open_targets()) == 1
    assert [r["reason"] for r in rejected_rows(library)] == ["library_caps"]
    assert store.journal(library)[-1]["reason"] == "library_caps"

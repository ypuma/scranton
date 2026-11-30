"""Defects the long-run simulation (test_longrun.py) found, each reduced to a minimal case."""
import pytest

from scranton_pipeline.errors import EngineError
from scranton_pipeline.skills import learn, store
from scranton_pipeline.skills.assess import decide

from .conftest import make_skill, seed
from .test_assess import arm_records
from .test_learn import failing_runs, proposal, rejected_rows


def held_library(library):
    # One trial and two proposals waiting for approval: three trial places are taken.
    seed(library, make_skill("review-trial-aaaaaa", situation="review.start", signal="next:review.repair"),
         make_skill("plan-held-bbbbbb", status="proposed"),
         make_skill("impl-held-cccccc", status="proposed", situation="implement.start", title="Read the step",
                    body="Read the files of the step first."), mode="propose")


def test_a_fourth_proposal_cannot_take_a_place_that_held_proposals_hold(tmp_path):
    # Seen in the simulation (seed 2, run 844): one trial and three proposals, so approving all of them broke the cap.
    library = tmp_path / "lib"
    held_library(library)
    gap = {"kind": "create", "situation": "plan.context", "signal": "next:plan.context", "runs": 5, "hits": 5, "rate": 1.0}
    out = learn.admit(library, gap, proposal(title="Ask once", body="Ask for every file you need in one round."), None)
    assert out["rejected"]["reason"] == "library_caps" and "3 trial skills" in out["rejected"]["diagnostics"][0]
    for skill_id in ("plan-held-bbbbbb", "impl-held-cccccc"):
        store.approve(library, skill_id)
    assert sum(s.status == "trial" for s in store.load(library).skills) == 3


def test_approving_beyond_the_cap_is_what_the_admission_check_prevents(tmp_path):
    library = tmp_path / "lib"
    held_library(library)
    seed(library, make_skill("ctx-held-dddddd", status="proposed", situation="plan.context", signal="next:plan.context",
                             title="Ask once", body="Ask for every file at once."), mode="propose")
    for skill_id in ("plan-held-bbbbbb", "impl-held-cccccc"):
        store.approve(library, skill_id)
    with pytest.raises(EngineError):
        store.approve(library, "ctx-held-dddddd")


def test_a_learning_cycle_with_every_place_held_makes_no_learner_call(tmp_path):
    library = tmp_path / "lib"
    held_library(library)
    failing_runs(library, situation="plan.context", signal="next:plan.context")
    calls = []
    result = learn.learn(library, propose=lambda user: calls.append(user) or proposal())
    assert result["gaps"] and result["skipped"] == "trial cap" and calls == [] and rejected_rows(library) == []


def test_an_active_skill_that_breaks_runs_is_retired_by_its_hold_out():
    # Seen in the simulation (seed 4): a run-breaking skill promoted by chance stayed active for good, and the last 500
    # runs succeeded less often (70%) than the same world without learning (82%): the hold-out only judged the signal.
    active = make_skill(status="active")
    harmful = arm_records("shown", 20, 20, "holdout", 6, 6, ok_a=8, ok_b=6)
    decision, reason, evidence = decide(active, harmful)
    assert (decision, reason) == ("retire", "harmful") and evidence["p_harm"] >= 0.97
    # Equal success keeps it; a locked skill is kept as well.
    assert decide(active, arm_records("shown", 20, 20, "holdout", 6, 6, ok_a=18, ok_b=6))[:2] == ("keep", "")
    assert decide(make_skill(status="active", locked=True), harmful)[:2] == ("keep", "locked")

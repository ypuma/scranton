"""A skill shown in one situation and measured in another; Python owns the target, and old libraries are unchanged."""
import json

from scranton_pipeline.cli import main
from scranton_pipeline.config import SkillsConfig
from scranton_pipeline.skills import assess, learn, runtime, store
from scranton_pipeline.skills.assess import decide, gaps, opportunities
from scranton_pipeline.skills.model import Library, SkillProposal, digest, problems

from .conftest import make_skill, seed
from .test_assess import write_records

IMPL = "next:implement.context"
CFG = SkillsConfig(enabled=True, library="lib", force=True)
SHOWN = make_skill("list-context-abc123", situation="plan.context", measured_in="implement.start", signal=IMPL,
                   title="List context files", body="List the files each step needs in context_files.")


def record(run_id, seq, *, arms=None, plan=True, impl=True, hit=False, plan_hit=False, review=None, status="succeeded"):
    calls = []
    if plan:
        calls.append({"role": "planner", "lane": None, "scope": "plan:r0", "situation": "plan.context",
                      "signals": [IMPL] if plan_hit else [], "shown": []})
    if impl:
        calls.append({"role": "implementer", "lane": None, "scope": "step:a", "situation": "implement.start",
                      "signals": [IMPL] if hit else [], "shown": []})
    if review is not None:
        calls.append({"role": "reviewer", "lane": None, "scope": "review:0", "situation": "review.start",
                      "signals": [review] if review else [], "shown": []})
    return {"schema": 1, "run_id": run_id, "seq": seq, "status": status, "arms": arms or {}, "llm_calls": 6 if hit else 5,
            "calls": calls, "details": []}


def test_opportunity_needs_both_situations_and_clean_counts_only_the_target():
    arms = {SHOWN.id: "treatment"}
    rows = [record("both0001", 1, arms=arms), record("noplan01", 2, arms=arms, plan=False),
            record("noimpl01", 3, arms=arms, impl=False), record("hit00001", 4, arms=arms, hit=True),
            # The signal on a call in the shown situation is not the target: still clean.
            record("planhit1", 5, arms=arms, plan_hit=True)]
    assert [r["run_id"] for r in opportunities(SHOWN, rows, ("treatment", "control"))] == ["both0001", "hit00001", "planhit1"]
    assert SHOWN.target == ("implement.start", IMPL) and SHOWN.measured == "implement.start"
    _, _, evidence = decide(SHOWN, rows)
    assert evidence["treatment"] == {"n": 3, "clean": 2, "ok": 3}
    same = make_skill("same-place-abc123", situation="implement.start", signal=IMPL)
    assert same.measured_in is None and same.target == ("implement.start", IMPL)
    assert [r["run_id"] for r in opportunities(same, [{**r, "arms": {same.id: "treatment"}} for r in rows], ("treatment", "control"))] == [
        "both0001", "noplan01", "hit00001", "planhit1"]


def test_trial_caps_per_shown_situation_and_per_target():
    elsewhere = make_skill("other-place-abc123", situation="plan.start", measured_in="implement.start", signal=IMPL)
    assert problems(Library(skills=[SHOWN, elsewhere])) == ["More than one trial skill for target: implement.start next:implement.context."]
    same_place = make_skill("same-place-abc123", situation="plan.context", signal="next:plan.context")
    assert problems(Library(skills=[SHOWN, same_place])) == ["More than one trial skill in situation: plan.context."]
    assert problems(Library(skills=[SHOWN, make_skill("review-only-abc123", situation="review.start", signal="next:review.repair")])) == []


def test_gap_exclusion_covers_shown_and_target_situations_of_trials():
    rows = [record(f"gap{i:05d}", i + 1, hit=True, plan_hit=True, review="next:review.repair") for i in range(6)]
    assert sorted((g["situation"], g["signal"]) for g in gaps(Library(), rows)) == [
        ("implement.start", IMPL), ("plan.context", IMPL), ("review.start", "next:review.repair")]
    # The trial is shown at plan.context and measured at implement.start: both situations are closed to new gaps.
    assert [(g["situation"], g["signal"]) for g in gaps(Library(skills=[SHOWN]), rows)] == [("review.start", "next:review.repair")]
    # A proposed skill occupies its shown and measured situations like a trial.
    proposed = SHOWN.model_copy(update={"status": "proposed"})
    assert [(g["situation"], g["signal"]) for g in gaps(Library(skills=[proposed]), rows)] == [("review.start", "next:review.repair")]


def test_regime_counts_runs_where_skills_shown_or_measured_there_were_shown():
    active = SHOWN.model_copy(update={"status": "active"})
    held = [record(f"held{i:05d}", i + 1, arms={active.id: "holdout"}, hit=True, plan_hit=True, review="next:review.repair") for i in range(5)]
    shown = [record(f"shown{i:04d}", 10 + i, arms={active.id: "shown"}, review="") for i in range(5)]
    found = {(g["situation"], g["signal"]): g for g in gaps(Library(skills=[active]), held + shown)}
    # Held-out runs are a different regime for both the shown and the measured situation, not for review.start.
    assert set(found) == {("review.start", "next:review.repair")} and found[("review.start", "next:review.repair")]["runs"] == 10
    fresh = [record(f"fresh{i:04d}", 20 + i, arms={active.id: "shown"}, hit=True) for i in range(3)]
    found = {(g["situation"], g["signal"]): g for g in gaps(Library(skills=[active]), held + shown + fresh)}
    revise = found[("implement.start", IMPL)]
    # The active skill owns the target although it is shown elsewhere: the gap revises it.
    assert (revise["kind"], revise["skill"], revise["runs"], revise["hits"]) == ("revise", active.id, 8, 3)


def gap_library(tmp_path, *skills):
    library = tmp_path / "lib"
    rows = [record(f"run{i:05d}", i + 1, hit=True) for i in range(6)]
    if skills:
        seed(library, *skills)
        rows = [{**r, "arms": {s.id: "shown" for s in skills}} for r in rows]
    library.mkdir(parents=True, exist_ok=True)
    write_records(library, rows)
    found = [g for g in gaps(store.load(library), store.records(library)) if g["situation"] == "implement.start"]
    return library, found[0]


def proposal(**kw):
    return SkillProposal.model_validate({"action": "create", "title": "List context files", "body": "List every file a step needs in its context_files.",
                                         "rationale": "Implementers ask for files the plan could have listed.", **kw})


def test_admission_lets_the_learner_choose_where_the_skill_is_shown(tmp_path):
    library, gap = gap_library(tmp_path)
    assert (gap["kind"], gap["situation"], gap["signal"]) == ("create", "implement.start", IMPL)
    outcome = learn.admit(library, gap, proposal(situation="plan.context", signal="fail:x"), None)
    skill = store.load(library).get(outcome["admitted"])
    assert (skill.situation, skill.measured_in, skill.signal, skill.target) == ("plan.context", "implement.start", IMPL, ("implement.start", IMPL))
    saved = json.loads((library / "library.json").read_text())["skills"][0]
    assert saved["measured_in"] == "implement.start"

    other, gap = gap_library(tmp_path / "default")
    admitted = learn.admit(other, gap, proposal(), None)["admitted"]
    skill = store.load(other).get(admitted)
    assert (skill.situation, skill.measured_in) == ("implement.start", None)
    assert "measured_in" not in json.loads((other / "library.json").read_text())["skills"][0]
    # Naming the gap's own situation is the same as naming none.
    third, gap = gap_library(tmp_path / "same")
    admitted = learn.admit(third, gap, proposal(situation="implement.start"), None)["admitted"]
    skill = store.load(third).get(admitted)
    assert skill.measured_in is None


def test_invalid_or_misplaced_situations_are_rejected(tmp_path):
    library, gap = gap_library(tmp_path)
    outcome = learn.admit(library, gap, proposal(situation="plan.nowhere"), None)
    assert outcome["rejected"]["reason"] == "situation" and store.load(library).skills == []
    assert outcome["rejected"]["proposal"]["situation"] == "plan.nowhere"
    members = [make_skill(f"member-{i}-abc123", status="active", situation="plan.context", signal=f"violation:kind_{chr(97 + i)}")
               for i in range(4)]
    merging = tmp_path / "merge"
    seed(merging, *members)
    write_records(merging, [record("merge0001", 1, arms={m.id: "shown" for m in members})])
    merge = next(g for g in gaps(store.load(merging), store.records(merging)) if g["kind"] == "consolidate")
    merged = SkillProposal.model_validate({"action": "merge", "supersedes": [m.id for m in members], "situation": "plan.start",
                                           "title": "Merged", "body": "One merged line.", "rationale": "Frees prompt space."})
    assert learn.admit(merging, merge, merged, None)["rejected"]["reason"] == "situation"
    # A rejected body may not be retried (it is rejection memory), so the placed merge uses new words.
    placed = merged.model_copy(update={"situation": "plan.context", "body": "One merged line for planning."})
    assert "admitted" in learn.admit(merging, merge, placed, None)


def test_revise_may_move_the_skill_and_keeps_the_target(tmp_path):
    old = make_skill("impl-advice-abc123", status="active", situation="implement.start", signal=IMPL,
                     title="Ask once", body="Ask for every file you need in one round.")
    library, gap = gap_library(tmp_path, old)
    assert (gap["kind"], gap["skill"]) == ("revise", old.id)
    moved = proposal(action="revise", supersedes=[old.id], situation="plan.context")
    admitted = learn.admit(library, gap, moved, None)["admitted"]
    skill = store.load(library).get(admitted)
    assert (skill.situation, skill.target, skill.supersedes) == ("plan.context", ("implement.start", IMPL), [old.id])
    # The trial suppresses the old skill in its treatment arm although they are shown in different situations.
    arms = runtime.assign(store.load(library), "anyrun", CFG)
    assert arms == {skill.id: "treatment", old.id: "suppressed"}


def test_skill_renders_only_where_it_is_shown_and_pins_its_measurement():
    pinned = runtime.pin(Library(skills=[SHOWN]), "run00001", CFG)
    assert pinned is not None
    assert pinned.dump()["skills"][0]["measured_in"] == "implement.start"
    assert runtime.text(pinned, "plan.context", 1500)[1] == [SHOWN.id]
    assert runtime.text(pinned, "implement.start", 1500) == ("", [])
    plain = runtime.pin(Library(skills=[make_skill()]), "run00001", CFG)
    assert plain is not None and "measured_in" not in plain.dump()["skills"][0]


def test_learner_prompt_offers_situations_and_the_judging_rule(tmp_path):
    active = SHOWN.model_copy(update={"status": "active", "id": "list-files-abc123"})
    library, gap = gap_library(tmp_path, active)
    prompt = json.loads(learn.learner_prompt(store.load(library), gap))
    assert {s["id"]: s["role"] for s in prompt["situations"]}["plan.context"] == "planner"
    assert {s["id"] for s in prompt["situations"]} >= {"plan.start", "implement.start", "review.start"}
    assert all(s["description"] for s in prompt["situations"])
    assert any("the skill is judged on the gap's situation and signal regardless" in r for r in prompt["rules"])
    # The skill shown at plan.context but measured here is one of this gap's current skills.
    assert [(s["id"], s["situation"], s["measured_in"]) for s in prompt["skills"]] == [(active.id, "plan.context", "implement.start")]


def test_cli_status_documents_measured_in_only_when_set(tmp_path, capsys):
    library = tmp_path / "lib"
    seed(library, SHOWN, make_skill("plain-skill-abc123", situation="review.start", signal="next:review.repair"))
    assert main(["skills", "status", "--library", str(library)]) == 0
    skills = {s["id"]: s for s in json.loads(capsys.readouterr().out)["skills"]}
    assert skills[SHOWN.id]["measured_in"] == "implement.start" and "measured_in" not in skills["plain-skill-abc123"]


# Written before measured_in existed; its dump, pinned digests, decisions and gaps were recorded with that code.
LEGACY = {
    "schema": 1, "revision": 4, "settings": {"mode": "auto"},
    "skills": [
        {"id": "read-first-abc123", "title": "Read before planning", "body": "Request reads of every file you plan to modify.",
         "situation": "plan.start", "signal": "violation:unseen_target", "status": "active", "goal": "improve",
         "supersedes": [], "locked": False, "origin": {"by": "learner", "revision": 1, "rationale": "Gap", "gap": {"kind": "create"}},
         "reason": "better", "evidence": {"p_better": 0.97}, "changed_at": 2},
        {"id": "run-tests-def456", "title": "Run the tests", "body": "Check the failing test before editing.",
         "situation": "implement.start", "signal": "next:implement.checks_failed", "status": "trial", "goal": "improve",
         "supersedes": [], "locked": False, "origin": {"by": "learner", "revision": 3, "rationale": "", "gap": {}},
         "reason": "", "evidence": {}, "changed_at": 3},
        {"id": "old-advice-aaa111", "title": "Old advice", "body": "Something retired.",
         "situation": "review.start", "signal": "fail:review_failed", "status": "retired", "goal": "improve",
         "supersedes": [], "locked": False, "origin": {"by": "human", "revision": 0, "rationale": "", "gap": {}},
         "reason": "worse", "evidence": {}, "changed_at": 1},
    ],
}


def legacy_records():
    rows = []
    for i in range(24):
        arms = {"read-first-abc123": "shown" if i % 5 else "holdout", "run-tests-def456": "treatment" if i % 2 else "control"}
        calls = [{"role": "planner", "lane": None, "scope": "plan:r0", "situation": "plan.start",
                  "signals": ["violation:unseen_target"] if i % 3 == 0 else [], "shown": []},
                 {"role": "implementer", "lane": None, "scope": "step:fix", "situation": "implement.start",
                  "signals": ["next:implement.checks_failed"] if i % 2 == 0 or i % 7 == 0 else [], "shown": []},
                 {"role": "reviewer", "lane": None, "scope": "review", "situation": "review.start",
                  "signals": ["next:review.repair"] if i % 4 == 0 else [], "shown": []}]
        rows.append({"schema": 1, "run_id": f"legacy{i:03d}", "seq": i + 1, "status": "failed" if i % 11 == 0 else "succeeded",
                     "arms": arms, "llm_calls": 4 + i % 3, "calls": calls, "details": []})
    return rows


def test_library_written_before_measured_in_loads_pins_and_assesses_identically():
    library = store.parse(json.dumps(LEGACY))
    assert library.dump() == LEGACY and all(s.measured_in is None for s in library.skills)
    assert digest(library.dump()) == "00c4863876185d055d35d5c6f8ff5e732ae04fd3945a64d64cd1aee53a0a0720"
    cfg = SkillsConfig(enabled=True, library="unused")
    pins = {r: runtime.identity(runtime.pin(library, r, cfg))["digest"] for r in ("run-a", "run-b")}
    assert pins == {"run-a": "3a0f63d18e490508581a3874bc83e000c146342741cf7bb28a23c9b2d1252f5a",
                    "run-b": "09ea680298ed45f02d9f25a97e45725946cf11b4447807dd90b18c59905ea876"}
    rows = legacy_records()
    decisions = {s.id: decide(s, rows) for s in library.skills}
    # tokens_t/tokens_c and rounds_t/rounds_c were added to the evidence later; everything recorded before is unchanged.
    later = {"tokens_t", "tokens_c", "rounds_t", "rounds_c"}
    recorded = {i: (d, r, {k: v for k, v in ev.items() if k not in later}) for i, (d, r, ev) in decisions.items()}
    assert digest(recorded) == "ab1b59106dff424bc157b39c2dac1d39f628c49b614d108a600a1bd546cd448e"
    found = assess.gaps(library, rows)
    assert [(g["kind"], g["situation"], g["signal"], g["runs"], g["hits"]) for g in found] == [
        ("revise", "plan.start", "violation:unseen_target", 19, 6), ("create", "review.start", "next:review.repair", 24, 6)]
    assert digest(found) == "4b377226d60c1678d4b9bbefc8845b165061ec1685c9e63e49042be9f76705bf"

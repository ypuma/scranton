import json
import math
import random

import pytest

from scranton_pipeline.skills import assess, store
from scranton_pipeline.skills.assess import Policy, decide, gaps, prob_better
from scranton_pipeline.skills.model import Library

from .conftest import make_record, make_skill

SKILL = "read-first-abc123"


def numeric(clean_t, n_t, clean_c, n_c, steps=4000):
    def pdf(x, a, b):
        return math.exp((a - 1) * math.log(x) + (b - 1) * math.log1p(-x) - (math.lgamma(a) + math.lgamma(b) - math.lgamma(a + b)))
    a_t, b_t, a_c, b_c = 1 + clean_t, 1 + n_t - clean_t, 1 + clean_c, 1 + n_c - clean_c
    total, cdf, h = 0.0, 0.0, 1 / steps
    for i in range(steps):
        x = (i + 0.5) * h
        cdf += pdf(x, a_c, b_c) * h
        total += pdf(x, a_t, b_t) * (cdf - pdf(x, a_c, b_c) * h / 2) * h
    return total


def arm_records(arm_a, n_a, clean_a, arm_b, n_b, clean_b, *, ok_a=None, ok_b=None, skill=SKILL, start=0):
    rows = []
    for arm, n, clean, ok in ((arm_a, n_a, clean_a, ok_a), (arm_b, n_b, clean_b, ok_b)):
        for index in range(n):
            rows.append(make_record(f"{arm}{start + index:05d}", arms={skill: arm}, hit=index >= clean,
                                    status="succeeded" if ok is None or index < ok else "failed", seq=len(rows) + 1 + start))
    return rows


def test_prob_better_properties_and_numeric_values():
    assert prob_better(0, 0, 0, 0) == pytest.approx(0.5)
    for args in ((3, 5, 1, 5), (9, 10, 2, 12), (0, 4, 4, 4), (7, 20, 7, 20)):
        value = prob_better(*args)
        assert value == pytest.approx(numeric(*args), abs=2e-3)
        assert value + prob_better(args[2], args[3], args[0], args[1]) == pytest.approx(1)
    assert prob_better(7, 20, 7, 20) == pytest.approx(0.5)
    values = [prob_better(clean, 10, 5, 10) for clean in range(11)]
    assert values == sorted(values) and values[0] < 0.01 and values[-1] > 0.99
    assert prob_better(5, 5, 0, 5) > 0.99 and prob_better(50, 50, 0, 50) <= 1.0


def test_trial_decisions():
    trial = make_skill()
    assert decide(trial, arm_records("treatment", 5, 5, "control", 5, 0))[:2] == ("promote", "better")
    assert decide(trial, arm_records("treatment", 5, 0, "control", 5, 5))[:2] == ("retire", "worse")
    harmful = arm_records("treatment", 5, 5, "control", 5, 0, ok_a=0, ok_b=5)
    assert decide(trial, harmful)[:2] == ("retire", "harmful")
    # min_arm in both arms: four strong control runs are not enough.
    assert decide(trial, arm_records("treatment", 10, 10, "control", 4, 0))[:2] == ("keep", "")
    even = arm_records("treatment", 20, 10, "control", 20, 10)
    assert decide(trial, even)[:2] == ("retire", "no_measurable_effect")
    assert decide(trial, even[:10] + even[20:30])[:2] == ("keep", "")
    consolidate = make_skill(goal="consolidate")
    assert decide(consolidate, even)[:2] == ("promote", "noninferior")
    assert decide(consolidate, arm_records("treatment", 20, 7, "control", 20, 10))[:2] == ("retire", "no_measurable_effect")
    locked = make_skill(locked=True)
    assert decide(locked, arm_records("treatment", 5, 0, "control", 5, 5))[:2] == ("keep", "locked")
    _, _, evidence = decide(trial, arm_records("treatment", 5, 5, "control", 5, 0))
    assert evidence["treatment"] == {"n": 5, "clean": 5, "ok": 5} and evidence["control"] == {"n": 5, "clean": 0, "ok": 5}
    assert evidence["calls_t"] == evidence["calls_c"] == 4 and 0 <= evidence["p_harm"] <= 1
    # Runs without the skill's situation are no opportunity; runs without an arm do not count.
    other = [make_record(f"other{i:03d}", arms={SKILL: "control"}, situation="review.start", hit=True) for i in range(9)]
    unrelated = [make_record(f"none{i:04d}", hit=True) for i in range(9)]
    assert decide(trial, arm_records("treatment", 5, 5, "control", 5, 0) + other + unrelated)[2]["control"]["n"] == 5


def test_active_decay_window_and_lock():
    active = make_skill(status="active")
    decayed = arm_records("shown", 5, 0, "holdout", 5, 5)
    assert decide(active, decayed)[:2] == ("retire", "decayed")
    assert decide(active, arm_records("shown", 5, 5, "holdout", 5, 0))[:2] == ("keep", "")
    assert decide(active, arm_records("shown", 5, 0, "holdout", 4, 4))[:2] == ("keep", "")
    assert decide(make_skill(status="active", locked=True), decayed)[:2] == ("keep", "locked")
    # Only the newest window of opportunities is judged.
    old = arm_records("shown", 30, 0, "holdout", 30, 30)
    recent = arm_records("shown", 6, 6, "holdout", 6, 6, start=100)
    assert decide(active, old + recent, Policy(window=12))[:2] == ("keep", "")
    assert decide(active, old + recent, Policy(window=200))[:2] == ("retire", "decayed")


def seed(directory, *skills):
    def apply(library):
        library.skills.extend(skills)
        return [{"action": "add", "skill": s.id} for s in skills]
    store.mutate(directory, apply, action="add", by="human")


def write_records(directory, rows):
    with (directory / "experience.jsonl").open("a") as stream:
        for row in rows:
            stream.write(json.dumps(row) + "\n")


def test_apply_promotes_retires_superseded_and_skips_evidence_only_revisions(tmp_path):
    library = tmp_path / "lib"
    old = make_skill("old-advice", status="active")
    kept = make_skill("kept-advice", status="active", situation="implement.start", signal="violation:unseen_target", locked=True)
    new = make_skill(supersedes=["old-advice", "kept-advice"])
    seed(library, old, kept, new)
    write_records(library, arm_records("treatment", 2, 2, "control", 2, 0))
    revision = store.load(library).revision
    assert assess.apply(library) == {"promoted": [], "retired": [], "revision": revision}
    assert store.load(library).get(SKILL).evidence["treatment"]["n"] == 2
    journal = len(store.journal(library))
    assert assess.apply(library)["revision"] == revision and len(store.journal(library)) == journal
    write_records(library, arm_records("treatment", 3, 3, "control", 3, 0, start=10))
    result = assess.apply(library)
    assert result == {"promoted": [SKILL], "retired": ["old-advice"], "revision": revision + 1}
    current = store.load(library)
    assert current.get(SKILL).status == "active" and current.get(SKILL).reason == "better"
    assert current.get("old-advice").status == "retired" and current.get("old-advice").reason == f"superseded_by:{SKILL}"
    assert current.get("kept-advice").status == "active"
    rows = store.journal(library)[-2:]
    assert [(r["action"], r["skill"], r["by"]) for r in rows] == [("promote", SKILL, "assess"), ("retire", "old-advice", "assess")]
    assert rows[0]["evidence"]["p_better"] > 0.95 and current.get(SKILL).changed_at == 16


def test_gap_thresholds_kinds_and_exclusions():
    def runs(n, hits, **kw):
        return [make_record(f"gap{i:05d}", hit=i < hits, seq=i + 1, details=[{"situation": "plan.start", "signal": "violation:unseen_target", "detail": f"d{i}"}] if i < hits else None, **kw) for i in range(n)]
    empty = Library()
    found = gaps(empty, runs(10, 3))
    assert [(g["kind"], g["situation"], g["signal"], g["runs"], g["hits"], g["rate"]) for g in found] == [("create", "plan.start", "violation:unseen_target", 10, 3, 0.3)]
    assert len(found[0]["details"]) == 3
    assert gaps(empty, runs(10, 2)) == []
    assert gaps(empty, runs(20, 3)) == []
    assert gaps(empty, runs(100, 40))[::-1] == [] and gaps(empty, runs(100, 40)[::-1])[0]["runs"] == 50
    assert gaps(Library(skills=[make_skill(status="proposed")]), runs(10, 5)) == []
    assert gaps(Library(skills=[make_skill("other-trial", signal="next:plan.repair")]), runs(10, 5)) == []
    active = make_skill("live-advice", status="active")
    shown = [make_record(f"s{i:05d}", arms={"live-advice": "shown"}, hit=i < 4) for i in range(8)]
    hold = [make_record(f"h{i:05d}", arms={"live-advice": "holdout"}, hit=True) for i in range(8)]
    revise = gaps(Library(skills=[active]), shown + hold)
    assert [(g["kind"], g["skill"], g["runs"], g["hits"]) for g in revise] == [("revise", "live-advice", 8, 4)]
    assert gaps(Library(skills=[active.model_copy(update={"locked": True})]), shown + hold)[0]["kind"] == "create"
    mixed = runs(10, 5) + [make_record(f"r{i:05d}", situation="review.start", signal="violation:unsupported_finding", hit=True) for i in range(6)]
    assert [g["situation"] for g in gaps(empty, mixed)] == ["review.start", "plan.start"]
    assert gaps(empty, [make_record(f"x{i:05d}", signal="fail:Weird9", hit=True) for i in range(6)]) == []


def test_gap_cooldown_counts_new_opportunities():
    retired = make_skill(status="retired", changed_at=10)
    old = [make_record(f"o{i:05d}", hit=True, seq=i + 1) for i in range(10)]
    fresh = [make_record(f"f{i:05d}", hit=True, seq=11 + i) for i in range(9)]
    library = Library(skills=[retired])
    assert gaps(library, old + fresh) == []
    other = [make_record(f"n{i:05d}", situation="review.start", seq=30 + i) for i in range(5)]
    assert gaps(library, old + fresh + other) == []
    assert gaps(library, old + fresh + [make_record("f0000099", hit=True, seq=99)])[0]["kind"] == "create"
    rejected = [{"situation": "plan.start", "signal": "violation:unseen_target", "seen": 15}]
    assert gaps(Library(), old + fresh, rejected=rejected) == []
    assert gaps(Library(), old + fresh, rejected=[{**rejected[0], "signal": "next:plan.repair"}]) != []


def test_consolidate_gap():
    actives = [make_skill(f"live-{i}", status="active", signal=f"violation:kind_{chr(97 + i)}") for i in range(4)]
    found = gaps(Library(skills=actives), [make_record("c0000001")])
    assert [(g["kind"], g["situation"], g["skills"]) for g in found] == [("consolidate", "plan.start", [s.id for s in actives])]
    assert gaps(Library(skills=actives[:3]), [make_record("c0000001")]) == []
    assert gaps(Library(skills=actives[:2]), [make_record("c0000001")], Policy(max_bytes=150))[0]["kind"] == "consolidate"
    assert gaps(Library(skills=[*actives, make_skill("trial-one", signal="next:plan.repair")]), [make_record("c0000001")]) == []


def test_consolidate_gap_counts_skills_that_share_a_target():
    # Two active skills for one target (a create while the owner was locked, then an unlock) are two prompt lines.
    actives = [make_skill(f"same-{i}", status="active") for i in range(3)]
    actives.append(make_skill("other-0", status="active", signal="next:plan.repair"))
    found = gaps(Library(skills=actives), [make_record("c0000001")])
    assert [(g["kind"], sorted(g["skills"])) for g in found] == [("consolidate", sorted(s.id for s in actives))]
    lines = [make_skill(f"long-{i}", status="active", body="x" * 300) for i in range(2)]
    assert [g["skills"] for g in gaps(Library(skills=lines), [make_record("c0000001")], Policy(max_bytes=700))] == [["long-0", "long-1"]]


def calls_record(run_id, seq, signals, *, arms=None, situation="plan.start"):
    return {**make_record(run_id, seq=seq, arms=arms), "calls": [
        {"role": "planner", "lane": None, "scope": "plan:r0", "situation": situation, "signals": signals, "shown": []}]}


def test_gaps_ignore_evidence_from_before_the_situations_active_skills():
    # Blind runs violated and needed a repair; then a skill for the violation became active and runs are clean.
    old = [calls_record(f"old{i:05d}", i + 1, ["next:plan.repair", "violation:unseen_target"]) for i in range(8)]
    new = [calls_record(f"new{i:05d}", 9 + i, [], arms={SKILL: "shown"}) for i in range(2)]
    library = Library(skills=[make_skill(status="active")])
    assert gaps(library, old + new) == []
    # Other situations are measured over all runs; the active skill's situation only where it was shown.
    review = [calls_record(f"rev{i:05d}", 20 + i, ["violation:unsupported_finding"], situation="review.start") for i in range(3)]
    assert [(g["situation"], g["signal"], g["runs"]) for g in gaps(library, old + new + review)] == [("review.start", "violation:unsupported_finding", 3)]
    held = [calls_record(f"hold{i:05d}", 30 + i, ["next:plan.repair"], arms={SKILL: "holdout"}) for i in range(5)]
    assert gaps(library, old + new + held) == []
    fresh = [calls_record(f"fresh{i:05d}", 40 + i, ["next:plan.repair"], arms={SKILL: "shown"}) for i in range(3)]
    found = gaps(library, old + new + held + fresh)
    assert [(g["kind"], g["signal"], g["runs"], g["hits"]) for g in found] == [("create", "next:plan.repair", 5, 3)]
    assert found[0]["contrast"] == {"clean": {"runs": 2, "mean_llm_calls": 4.0}, "hit": {"runs": 3, "mean_llm_calls": 4.0}}


def test_equal_gaps_prefer_violations_then_follow_on_then_failure_signals():
    rows = [calls_record(f"tie{i:05d}", i + 1, ["fail:checks_failed", "next:plan.repair", "violation:unseen_target"]) for i in range(4)]
    rows += [calls_record(f"rev{i:05d}", 10 + i, ["fail:checks_failed"], situation="review.start") for i in range(4)]
    assert [(g["situation"], g["signal"]) for g in gaps(Library(), rows)] == [
        ("plan.start", "violation:unseen_target"), ("plan.start", "next:plan.repair"),
        ("plan.start", "fail:checks_failed"), ("review.start", "fail:checks_failed")]


def interleaved(n, clean_t, clean_c, *, start=0):
    """Alternating treatment/control opportunities in seq order; the first clean_* of each arm are clean."""
    rows = []
    for index in range(n):
        arm, clean = ("treatment", clean_t) if index % 2 == 0 else ("control", clean_c)
        rows.append(make_record(f"i{start + index:05d}", arms={SKILL: arm}, hit=index // 2 >= clean, seq=start + index + 1))
    return rows


def test_trials_are_only_judged_at_spaced_looks():
    trial = make_skill()
    rows = interleaved(14, 7, 0)
    # Five clean treatment runs against five failing controls would promote, but 14 opportunities are judged on 10.
    assert decide(trial, rows[:12])[:2] == ("promote", "better")
    _, _, evidence = decide(trial, rows[:9])
    assert evidence["looked"] == 5 and evidence["treatment"]["n"] == 5 and evidence["control"]["n"] == 4
    # Five opportunities (three treatment, two control) are a look but too few per arm; the next look is at ten.
    assert decide(trial, rows[:9])[:2] == ("keep", "")
    assert decide(trial, rows[:10])[:2] == ("promote", "better")
    # Order is by seq, not by file order.
    assert decide(trial, rows[:10][::-1])[2]["looked"] == 10 == decide(trial, rows[:10])[2]["looked"]
    assert decide(trial, list(reversed(rows[:10])))[:2] == decide(trial, rows[:10])[:2] == ("promote", "better")
    # max_trial closes the trial even when it is not a multiple of look_every.
    policy = Policy(max_trial=12, look_every=5)
    assert decide(trial, interleaved(12, 3, 3), policy)[:2] == ("retire", "no_measurable_effect")
    assert decide(trial, interleaved(11, 3, 3), policy)[:2] == ("keep", "")
    assert Policy().look_every == 5 and (Policy().promote, Policy().reject, Policy().harm, Policy().decay) == (0.95, 0.05, 0.97, 0.1)


def test_evidence_ignores_experience_from_before_the_last_status_change():
    trial = make_skill(changed_at=10)
    rows = interleaved(10, 5, 0) + interleaved(4, 0, 0, start=10)
    _, _, evidence = decide(trial, rows)
    assert evidence["treatment"]["n"] == 2 and evidence["control"]["n"] == 2 and evidence["looked"] == 0


def test_rollback_does_not_let_old_evidence_repeat_the_undone_decision(tmp_path):
    library = tmp_path / "lib"
    seed(library, make_skill())
    trial_revision = store.load(library).revision
    write_records(library, interleaved(10, 5, 0))
    assert assess.apply(library)["promoted"] == [SKILL]
    restored = store.rollback(library, trial_revision)
    assert restored.get(SKILL).status == "trial" and restored.get(SKILL).changed_at == 10
    assert assess.apply(library) == {"promoted": [], "retired": [], "revision": restored.revision}
    skill = store.load(library).get(SKILL)
    assert skill.status == "trial" and skill.evidence["treatment"]["n"] == skill.evidence["control"]["n"] == 0

    retiring = tmp_path / "retiring"
    seed(retiring, make_skill())
    revision = store.load(retiring).revision
    write_records(retiring, interleaved(10, 0, 5))
    assert assess.apply(retiring)["retired"] == [SKILL] and store.load(retiring).get(SKILL).reason == "worse"
    store.rollback(retiring, revision)
    assert assess.apply(retiring)["retired"] == []
    assert store.load(retiring).get(SKILL).status == "trial"
    # New evidence after the rollback is judged on its own.
    write_records(retiring, interleaved(10, 0, 5, start=10))
    assert assess.apply(retiring)["retired"] == [SKILL]


def simulate(rng, clean_t, clean_c, ok_t, ok_c, policy):
    t = {"n": 0, "clean": 0, "ok": 0}
    c = {"n": 0, "clean": 0, "ok": 0}
    for opportunity in range(1, policy.max_trial + 1):
        arm, clean, ok = (t, clean_t, ok_t) if rng.random() < 0.5 else (c, clean_c, ok_c)
        arm["n"] += 1
        arm["clean"] += rng.random() < clean
        arm["ok"] += rng.random() < ok
        if assess.looked(opportunity, policy) == opportunity:
            decision = assess.verdict(t, c, "improve", policy)
            if decision[0] != "keep":
                return decision
    return "keep", ""


def test_default_policy_operating_characteristics():
    policy = Policy()
    rng = random.Random(7)

    def rates(clean_t, clean_c, ok_t=0.9, ok_c=0.9, trials=2000):
        outcomes = [simulate(rng, clean_t, clean_c, ok_t, ok_c, policy) for _ in range(trials)]
        return (sum(d == "promote" for d, _ in outcomes) / trials, sum(r == "harmful" for _, r in outcomes) / trials)
    measured = {"no_effect": rates(0.5, 0.5), "strong": rates(0.95, 0.4), "hurts_target": rates(0.3, 0.6),
                "breaks_runs": rates(0.6, 0.6, 0.5, 0.9)}
    assert measured["no_effect"][0] < 0.20, measured
    assert measured["strong"][0] > 0.95, measured
    assert measured["hurts_target"][0] < 0.02, measured
    assert measured["breaks_runs"][0] < 0.12 and measured["breaks_runs"][1] > 0.60, measured


def calls_rows(n_t, clean_t, calls_t, n_c, clean_c, calls_c, *, signal="next:implement.context", tokens=None, rounds=None):
    """Interleaved arms with fixed model calls and context rounds ({arm: (planner, implementer)}) per run in each arm."""
    rows = []
    for arm, n, clean, calls in (("treatment", n_t, clean_t, calls_t), ("control", n_c, clean_c, calls_c)):
        for index in range(n):
            row = make_record(f"{arm[0]}{index:05d}", arms={SKILL: arm}, hit=index >= clean, signal=signal, llm_calls=calls)
            planner, implementer = (rounds or {}).get(arm, (0, 0))
            row["calls"] += [{"role": "planner", "situation": "plan.context", "signals": []}] * planner
            row["calls"] += [{"role": "implementer", "situation": "implement.context", "signals": []}] * implementer
            if tokens is not None:
                row["tokens"] = tokens[arm]
            rows.append(row)
    for seq, row in enumerate(sorted(rows, key=lambda r: (int(r["run_id"][1:]), r["run_id"][0] != "t")), 1):
        row["seq"] = seq
    return rows


SAVES = {"treatment": (1, 0), "control": (1, 1)}
MOVES = {"treatment": (2, 0), "control": (1, 1)}


def test_efficiency_skill_needs_fewer_context_rounds_to_be_promoted():
    assert assess.EFFICIENCY == {"next:implement.context", "next:plan.context"}
    for signal in sorted(assess.EFFICIENCY):
        skill = make_skill(situation="plan.start", signal=signal)
        # The proxy moved (5 of 5 clean against 0 of 5) but the round moved to the planner: the trial goes on, whatever
        # the total model calls say (they also count unrelated repairs and failed checks).
        for calls_t in (3, 5, 6):
            rows = calls_rows(5, 5, calls_t, 5, 0, 5, signal=signal, rounds=MOVES)
            assert decide(skill, rows)[:2] == ("keep", ""), (signal, calls_t)
        no_rounds = calls_rows(5, 5, 4, 5, 0, 5, signal=signal)
        assert decide(skill, no_rounds)[:2] == ("keep", "")
        # Fewer rounds over all roles promote, even with more model calls in total.
        for calls_t in (4, 7):
            assert decide(skill, calls_rows(5, 5, calls_t, 5, 0, 5, signal=signal, rounds=SAVES))[:2] == ("promote", "better")
        # Worse is judged before the saving.
        assert decide(skill, calls_rows(5, 0, 6, 5, 5, 5, signal=signal, rounds=SAVES))[:2] == ("retire", "worse")
    # The same tallies for a failure or violation signal promote as before.
    for signal in ("violation:unseen_target", "next:plan.repair", "fail:checks_failed"):
        assert decide(make_skill(signal=signal), calls_rows(5, 5, 5, 5, 0, 5, signal=signal, rounds=MOVES))[:2] == ("promote", "better")
    # Tallies without rounds still work for other signals.
    assert assess.verdict({"n": 5, "clean": 5, "ok": 5}, {"n": 5, "clean": 0, "ok": 5}, "improve") == ("promote", "better")
    assert assess.verdict({"n": 5, "clean": 5, "ok": 5, "rounds": 5}, {"n": 5, "clean": 0, "ok": 5, "rounds": 10}, "improve",
                          efficiency=True) == ("promote", "better")
    assert assess.verdict({"n": 5, "clean": 5, "ok": 5, "rounds": 10, "calls": 20}, {"n": 5, "clean": 0, "ok": 5, "rounds": 10,
                          "calls": 40}, "improve", efficiency=True) == ("keep", "")


def test_efficiency_trial_without_a_saving_retires_at_max_trial():
    skill = make_skill(situation="plan.start", signal="next:plan.context")
    policy = Policy(max_trial=12, look_every=5)
    # 6 of 6 clean against 0 of 6 at the forced last look, with equal rounds: no saving, though fewer calls.
    assert decide(skill, calls_rows(6, 6, 4, 6, 0, 5, signal="next:plan.context", rounds=MOVES), policy)[:2] == ("retire", "no_saving")
    assert decide(skill, calls_rows(6, 6, 5, 6, 0, 5, signal="next:plan.context", rounds=SAVES), policy)[:2] == ("promote", "better")
    # Without a credible effect the reason is unchanged.
    assert decide(skill, calls_rows(6, 3, 5, 6, 3, 5, signal="next:plan.context", rounds=SAVES), policy)[:2] == ("retire", "no_measurable_effect")


def test_evidence_reports_mean_rounds_per_arm():
    _, _, evidence = decide(make_skill(signal="next:implement.context"), calls_rows(5, 5, 4, 5, 0, 5, rounds=SAVES))
    assert (evidence["rounds_t"], evidence["rounds_c"]) == (1, 2) and (evidence["calls_t"], evidence["calls_c"]) == (4, 5)
    empty = assess.evidence(make_skill(), [], ("treatment", "control"))
    assert empty["rounds_t"] is None and empty["rounds_c"] is None
    assert assess.rounds({"calls": [{"situation": "plan.context"}, {"situation": "implement.context"}, {"situation": "plan.start"}]}) == 2


def test_evidence_reports_mean_tokens_per_arm():
    rows = calls_rows(5, 5, 4, 5, 0, 5, tokens={"treatment": 1000, "control": 1500}, rounds=SAVES)
    rows[0].pop("tokens")
    _, _, evidence = decide(make_skill(signal="next:implement.context"), rows)
    assert (evidence["tokens_t"], evidence["tokens_c"]) == (800, 1500)
    empty = assess.evidence(make_skill(), [], ("treatment", "control"))
    assert empty["tokens_t"] is None and empty["tokens_c"] is None

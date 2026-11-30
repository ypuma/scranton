"""Admission, learner prompt, regression gate and learner failure handling; no pipeline runs and no model calls."""
import json

import pytest

from scranton_pipeline.errors import EngineError
from scranton_pipeline.observability import _rows
from scranton_pipeline.skills import assess, learn, store
from scranton_pipeline.skills.assess import Policy
from scranton_pipeline.skills.model import SkillProposal

from .conftest import make_record, make_skill, seed
from .test_assess import write_records

SIGNAL = "violation:unseen_target"
GOOD = {"action": "create", "title": "Read before planning", "body": "Request reads of the files you intend to change first.",
        "rationale": "Plans made blind cite unseen targets."}


def proposal(**kw):
    return SkillProposal.model_validate({**GOOD, **kw})


def failing_runs(library, n=6, hits=6, *, situation="plan.start", signal=SIGNAL, start=1, arms=None, llm_calls=6):
    rows = [make_record(f"run{start + i:05d}", hit=i < hits, seq=start + i, situation=situation, signal=signal, arms=arms,
                        llm_calls=llm_calls if i < hits else 4,
                        details=[{"situation": situation, "signal": signal, "detail": f"detail {i}"}] if i < hits else None)
            for i in range(n)]
    library.mkdir(parents=True, exist_ok=True)
    write_records(library, rows)
    return rows


def open_gap(library, policy=assess.DEFAULT, kind=None):
    found = assess.gaps(store.load(library), store.records(library), policy, _rows(library / "rejected.jsonl"))
    return next(g for g in found if kind is None or g["kind"] == kind)


def rejected_rows(library):
    return _rows(library / "rejected.jsonl")


def test_admitted_skill_has_a_python_owned_target(tmp_path):
    library = tmp_path / "lib"
    failing_runs(library)
    gap = open_gap(library)
    # Extra keys are ignored: the model may choose where the skill is shown, never its target, goal or id.
    sneaky = SkillProposal.model_validate({**GOOD, "situation": "review.start", "signal": "fail:x", "id": "evil-skill",
                                           "goal": "consolidate", "measured_in": "review.start"})
    outcome = learn.admit(library, gap, sneaky, None)
    assert outcome["status"] == "trial"
    skill = store.load(library).get(outcome["admitted"])
    assert (skill.situation, skill.signal, skill.goal, skill.status) == ("review.start", SIGNAL, "improve", "trial")
    assert skill.measured_in == "plan.start" and skill.target == ("plan.start", SIGNAL)
    assert skill.id.startswith("read-before-planning-") and skill.id != "evil-skill"
    assert skill.origin.by == "learner" and skill.origin.gap == {"kind": "create", "runs": 6, "hits": 6, "rate": 1.0}
    assert skill.changed_at == 6
    row = store.journal(library)[-1]
    assert (row["action"], row["skill"], row["status"], row["by"]) == ("admit", skill.id, "trial", "learner")
    assert rejected_rows(library) == []


def test_propose_mode_holds_the_skill_as_proposed(tmp_path):
    library = tmp_path / "lib"
    failing_runs(library)
    store.configure(library, "propose")
    outcome = learn.admit(library, open_gap(library), proposal(), None)
    assert outcome["status"] == "proposed" and store.load(library).get(outcome["admitted"]).status == "proposed"


def reasons_case(tmp_path, name, mutate=None, **kw):
    library = tmp_path / name
    failing_runs(library)
    gap = open_gap(library)
    if mutate:
        mutate(library)
    before = store.load(library)
    outcome = learn.admit(library, gap, kw.pop("p"), kw.pop("gate", None), **kw)
    assert "rejected" in outcome, outcome
    after = store.load(library)
    # A rejection never changes the library or creates a revision.
    assert after.dump() == before.dump()
    return outcome["rejected"]


def test_every_rejection_reason_is_journaled_with_its_target(tmp_path):
    other_active = make_skill("other-active", status="active", signal="next:plan.repair", body="Something else entirely.")
    locked = make_skill("locked-active", status="active", signal="violation:unknown_citation", body="Locked advice.", locked=True)
    cases = {
        "none": {"p": proposal(action="none")},
        "action": {"p": proposal(action="revise", supersedes=["other-active"]),
                       "mutate": lambda d: seed(d, other_active)},
        "text_rules": {"p": proposal(body="Cite E-0123456789abc as proof <<<")},
        "supersedes": {"p": proposal(supersedes=["other-active"]), "mutate": lambda d: seed(d, other_active)},
        "duplicate": {"p": proposal(body="  something   ELSE entirely. "), "mutate": lambda d: seed(d, other_active)},
        "too_long": {"p": proposal(body="x " * 290), "policy": Policy(max_bytes=200)},
        "library_caps": {"p": proposal(), "mutate": lambda d: seed(d, *[make_skill(f"trial-{s.replace('.', '-')}", situation=s, body=f"Advice {s}.")
                                                                    for s in ("review.start", "implement.start", "plan.replan")])},
        "gate_failed": {"p": proposal(), "gate": lambda current, candidate: (False, ["Task baseline no longer meets its expectation"])},
    }
    for reason, case in cases.items():
        row = reasons_case(tmp_path, reason, **case)
        assert row["reason"] == reason, (reason, row)
        assert (row["situation"], row["signal"], row["kind"], row["seen"]) == ("plan.start", SIGNAL, "create", 6)
        assert row["proposal"]["title"] == GOOD["title"] and row["diagnostics"]
        assert rejected_rows(tmp_path / reason) == [row]
        journal = store.journal(tmp_path / reason)[-1]
        assert (journal["action"], journal["reason"], journal["by"], journal["situation"]) == ("reject_proposal", reason, "learner", "plan.start")
    # Locked actives cannot be superseded, and a revise must name the skill it revises.
    library = tmp_path / "revise"
    seed(library, make_skill("live-advice", status="active"), locked)
    failing_runs(library, arms={"live-advice": "shown", "locked-active": "shown"})
    gap = open_gap(library, kind="revise")
    assert gap["skill"] == "live-advice"
    assert learn.admit(library, gap, proposal(action="revise", supersedes=["locked-active"]), None)["rejected"]["reason"] == "supersedes"
    assert learn.admit(library, gap, proposal(action="revise", supersedes=[]), None)["rejected"]["reason"] == "supersedes"
    revised = learn.admit(library, gap, proposal(action="revise", supersedes=["live-advice"], body="Read every target first, then plan."), None)
    assert store.load(library).get(revised["admitted"]).supersedes == ["live-advice"]


def test_duplicate_of_retired_or_rejected_proposal(tmp_path):
    library = tmp_path / "lib"
    seed(library, make_skill("retired-one", status="retired", body=GOOD["body"].upper(), changed_at=0))
    failing_runs(library, n=12, hits=12)
    gap = open_gap(library)
    assert learn.admit(library, gap, proposal(), None)["rejected"]["reason"] == "duplicate"
    other = tmp_path / "other"
    failing_runs(other)
    gap = open_gap(other)
    assert learn.admit(other, gap, proposal(), lambda c, n: (False, ["regressed"]))["rejected"]["reason"] == "gate_failed"
    assert learn.admit(other, gap, proposal(), None)["rejected"]["reason"] == "duplicate"


def test_rejection_cools_the_target_down(tmp_path):
    library = tmp_path / "lib"
    failing_runs(library)
    gap = open_gap(library)
    learn.admit(library, gap, proposal(action="none"), None)
    policy = Policy(cooldown=3)
    assert [g for g in assess.gaps(store.load(library), store.records(library), policy, rejected_rows(library)) if g["signal"] == SIGNAL] == []
    failing_runs(library, n=3, hits=3, start=7)
    assert open_gap(library, policy)["signal"] == SIGNAL


def test_admission_revalidates_under_the_lock(tmp_path):
    library = tmp_path / "lib"
    failing_runs(library)
    gap = open_gap(library)

    def racing_gate(current, candidate):
        # Another cycle admits a trial skill in the same situation while this gate runs.
        seed(library, make_skill("racing-trial", signal="next:plan.repair", body="A different skill."))
        assert [s.id for s in candidate.skills if s.status == "trial"] == [candidate.skills[-1].id]
        return True, []
    row = learn.admit(library, gap, proposal(), racing_gate)["rejected"]
    assert row["reason"] == "stale"
    assert [s.id for s in store.load(library).skills] == ["racing-trial"]
    # A lost race is not evidence against the target.
    store.disable(library, "racing-trial")
    found = assess.gaps(store.load(library), store.records(library), Policy(cooldown=50), rejected_rows(library))
    assert any(g["signal"] == SIGNAL for g in found)


def test_gate_errors_skip_without_rejection(tmp_path):
    library = tmp_path / "lib"
    failing_runs(library)
    revision = store.load(library).revision

    def broken(current, candidate):
        raise TimeoutError("deadline")
    assert learn.admit(library, open_gap(library), proposal(), broken) == {"skipped": "gate_error: TimeoutError"}
    assert rejected_rows(library) == [] and store.load(library).revision == revision
    assert store.journal(library)[-1]["action"] == "learn_skipped"


def test_consolidation_signal_and_supersedes(tmp_path):
    library = tmp_path / "lib"
    actives = [make_skill(f"live-{c}", status="active", signal=f"violation:kind_{c}", body=f"Advice {c}.",
                          evidence={"treatment": {"n": n}, "control": {"n": 1}, "p_better": 0.9}) for c, n in zip("abcd", (2, 9, 4, 1), strict=True)]
    seed(library, *actives)
    failing_runs(library, n=1, hits=0, arms={s.id: "shown" for s in actives})
    gap = open_gap(library, kind="consolidate")
    merge = proposal(action="merge", supersedes=["live-a"], body="One merged rule for every plan.")
    row = learn.admit(library, gap, merge, None)["rejected"]
    assert row["reason"] == "supersedes" and row["kind"] == "consolidate"
    outcome = learn.admit(library, gap, merge.model_copy(update={"supersedes": ["live-a", "live-b", "live-c"]}), None)
    skill = store.load(library).get(outcome["admitted"])
    # The most-evidenced superseded skill (live-b, 10 opportunities) supplies the measured signal.
    assert (skill.goal, skill.signal, skill.supersedes) == ("consolidate", "violation:kind_b", ["live-a", "live-b", "live-c"])


def test_learner_prompt_is_bounded_redacted_and_remembers_rejections(tmp_path):
    library = tmp_path / "lib"
    secret = "sk-" + "a" * 40
    seed(library, make_skill("retired-one", status="retired", reason="no_measurable_effect", body="Old advice that failed."),
         make_skill("live-other", status="active", signal="next:plan.repair", body="Other live advice."))
    rows = failing_runs(library, n=10, hits=4, arms={"live-other": "shown"}, llm_calls=7)
    for row in rows[:4]:
        row["details"] = [{"situation": "plan.start", "signal": SIGNAL, "detail": f"token {secret} " + "y" * 150}]
    (library / "experience.jsonl").unlink()
    write_records(library, rows)
    gap = open_gap(library)
    learn._reject(library, gap, proposal(body="Rejected advice."), "gate_failed", ["regressed"])
    gap = open_gap(library, Policy(cooldown=0))
    text = learn.learner_prompt(store.load(library), gap, rejected_rows(library))
    data = json.loads(text)
    assert secret not in text
    assert data["gap"]["contrast"] == {"clean": {"runs": 6, "mean_llm_calls": 4.0}, "hit": {"runs": 4, "mean_llm_calls": 7.0}}
    assert data["situation"] == {"id": "plan.start", "description": "Before proposing targets."}
    assert [(m["source"], m["reason"]) for m in data["memory"]] == [("rejected", "gate_failed"), ("retired", "no_measurable_effect")]
    assert [s["id"] for s in data["skills"]] == ["live-other"] and data["output"] == {"action": "create"}
    assert len(data["details"]) == 4 and data["rules"]
    small = learn.learner_prompt(store.load(library), gap, rejected_rows(library), max_bytes=len(text.encode()) - 200)
    trimmed = json.loads(small)
    assert len(small.encode()) <= len(text.encode()) - 200 and len(trimmed["details"]) < 4 and trimmed["memory"] == data["memory"]
    with pytest.raises(EngineError):
        learn.learner_prompt(store.load(library), gap, rejected_rows(library), max_bytes=300)
    many = [{"situation": "plan.start", "signal": SIGNAL, "detail": "z" * 200}] * 8
    huge = {**gap, "details": many * 30}
    assert len(learn.learner_prompt(store.load(library), huge).encode()) <= learn.PROMPT_BYTES


def scripted_learn(library, outcomes, **kw):
    calls = []

    def propose(text):
        calls.append(json.loads(text))
        outcome = outcomes[len(calls) - 1]
        if isinstance(outcome, Exception):
            raise outcome
        return outcome
    return learn.learn(library, propose=propose, **kw), calls


def test_learner_failures_never_corrupt_the_library(tmp_path):
    library = tmp_path / "lib"
    failing_runs(library)
    before = store.load(library).dump()
    result, calls = scripted_learn(library, [learn.LearnerInvalid("beyond repair")])
    assert result["rejected"][0]["reason"] == "invalid_output" and result["rejected"][0]["proposal"] is None
    assert len(calls) == 1 and store.load(library).dump() == before
    for error, skipped in ((RuntimeError("provider"), "learner_error: RuntimeError"), (TimeoutError("late"), "deadline")):
        other = tmp_path / skipped.split(":")[0]
        failing_runs(other)
        result, _ = scripted_learn(other, [error])
        assert result["skipped"] == skipped and result["rejected"] == [] and rejected_rows(other) == []
        assert result["gaps"] and store.load(other).skills == []
        assert store.journal(other)[-1]["action"] == "learn_skipped"


def test_learn_proposes_for_top_gaps_and_recomputes_after_admission(tmp_path):
    library = tmp_path / "lib"
    failing_runs(library)
    failing_runs(library, n=6, hits=4, situation="review.start", signal="violation:unsupported_finding", start=7)
    # plan.start has two targets (violation and the follow-on next:) plus review.start; after the first admission
    # the second plan.start target is closed (one trial per situation), so the second proposal goes to review.start.
    write_records(library, [{**make_record(f"x{i:05d}", seq=20 + i), "calls": [
        {"role": "planner", "lane": None, "scope": "plan:r0", "situation": "plan.start", "signals": [SIGNAL, "next:plan.repair"], "shown": []}]}
        for i in range(6)])
    review = proposal(title="Assess shown hunks", body="Assess only the hunks shown in the diff.")
    result, calls = scripted_learn(library, [proposal(), review], max_proposals=2)
    assert [c["gap"]["situation"] for c in calls] == ["plan.start", "review.start"]
    assert calls[0]["gap"]["signal"] == SIGNAL
    assert len(result["admitted"]) == 2 and result["skipped"] is None
    assert sorted(s.situation for s in store.load(library).skills) == ["plan.start", "review.start"]
    with pytest.raises(EngineError):
        learn.learn(library, propose=lambda _: proposal(), max_proposals=9)
    store.configure(library, "observe")
    assert learn.learn(library, propose=lambda _: pytest.fail("observe mode never proposes"))["skipped"] == "mode observe"


def rollout_results(*rows, mean=None):
    tasks = [{"id": i, "expect_met": met, "adjusted": adj} for i, met, adj in rows]
    return {"tasks": tasks, "mean_adjusted": mean if mean is not None else sum(t["adjusted"] for t in tasks) / len(tasks)}


def test_pack_gate_compares_against_one_cached_baseline(tmp_path):
    seen = []
    results = {"current": rollout_results(("a", True, 1.0), ("b", False, 0.5)),
               "good": rollout_results(("a", True, 1.0), ("b", False, 0.5)),
               "lost": rollout_results(("a", False, 1.0), ("b", True, 1.0)),
               "lower": rollout_results(("a", True, 1.0), ("b", False, 0.4))}

    def rollout(library, directory):
        label = "current" if directory.name.endswith("current") else library.skills[-1].body
        seen.append((directory.name, label, library.settings.mode))
        return results[label]
    library = tmp_path / "lib"
    store.configure(library, "propose")
    current = store.load(library)
    gate = learn.pack_gate(None, None, tmp_path / "gate", rollout=rollout)

    def candidate(body):
        value = current.model_copy(deep=True)
        value.skills.append(make_skill(f"cand-{body}", body=body))
        return value
    assert gate(current, candidate("good")) == (True, [])
    assert not gate.failed
    ok, diagnostics = gate(current, candidate("lost"))
    assert not ok and diagnostics[0] == "Task a no longer meets its expectation" and gate.failed
    ok, diagnostics = gate(current, candidate("lower"))
    assert not ok and diagnostics[0].startswith("Validation mean regressed: 0.7000 < 0.7500")
    assert [s[:2] for s in seen] == [("01-current", "current"), ("02-candidate", "good"), ("03-candidate", "lost"), ("04-candidate", "lower")]
    assert {s[2] for s in seen} == {"auto"} and (tmp_path / "gate" / "FAILED").is_file()


def test_run_learning_keeps_only_the_newest_failed_gates(tmp_path, monkeypatch):
    library = tmp_path / "lib"
    script = tmp_path / "learner.json"
    script.write_text(json.dumps([{**GOOD, "body": f"Advice number {i}."} for i in range(5)]))
    cycles = iter(range(5))

    def fake_pack_gate(pack, cfg, out, **kw):
        number = next(cycles)

        def rollout(lib, directory):
            directory.mkdir(parents=True)
            # The first four candidates regress the pack; the fifth does not.
            return rollout_results(("baseline", not (directory.name.endswith("candidate") and number < 4), 1.0))
        return learn.PackGate(rollout, out)
    monkeypatch.setattr(learn, "pack_gate", fake_pack_gate)
    kept = []
    for index in range(5):
        failing_runs(library, n=12, hits=12, start=1 + index * 12)
        result = learn.run_learning(library, script=script, policy=Policy(cooldown=0))
        kept.append(result["gate"]["kept"])
    assert all(kept[:4]) and kept[4] is None and result["admitted"]
    assert [r["reason"] for r in rejected_rows(library)] == ["gate_failed"] * 4
    remaining = sorted(p.name for p in (library / "gate").iterdir())
    assert remaining == sorted(path.rsplit("/", 1)[-1] for path in kept[1:4])
    assert _rows(library / "usage.jsonl")[-1]["role"] == "refiner" and len(_rows(library / "usage.jsonl")) == 5


def test_evaluate_task_config_mirrors_graph_for_a_skills_library(tmp_path):
    from scranton_pipeline.evals.evaluate import base_config, task_config
    from scranton_pipeline.evals.pack import load_pack
    pack = load_pack("core")
    cfg = base_config(pack, None, "scripted", False)
    task = pack.manifest.tasks[0]
    (tmp_path / "a").mkdir()
    (tmp_path / "b").mkdir()
    plain = task_config(pack, task, cfg, tmp_path / "a", "scripted", None)
    forced = task_config(pack, task, cfg, tmp_path / "b", "scripted", None, tmp_path / "lib")
    assert plain.skills == cfg.skills and "skills" not in plain.model_dump(mode="json", by_alias=True)
    assert (forced.skills.enabled, forced.skills.force, forced.skills.library) == (True, True, str((tmp_path / "lib").absolute()))
    assert forced.model_copy(update={"skills": cfg.skills, "models": plain.models}).model_dump() == plain.model_dump()


def test_evaluation_never_feeds_an_operator_library(tmp_path):
    from scranton_pipeline.config import SandboxConfig, SkillsConfig
    from scranton_pipeline.evals.evaluate import base_config, evaluate, task_config
    from scranton_pipeline.evals.pack import load_pack
    pack = load_pack("core")
    library = tmp_path / "operator-library"
    seed(library, make_skill(status="active"))
    before = {p.relative_to(library): p.read_bytes() for p in library.rglob("*") if p.is_file() and p.name != ".lock"}
    cfg = base_config(pack, None, "scripted", False).model_copy(update={
        "sandbox": SandboxConfig(mode="host"), "skills": SkillsConfig(enabled=True, library=str(library))})
    (tmp_path / "t").mkdir()
    assert task_config(pack, pack.manifest.tasks[0], cfg, tmp_path / "t", "scripted", None).skills.enabled is False
    result = evaluate(pack, tmp_path / "eval", cfg=cfg, tasks="baseline", trust_host=True)
    assert [t["id"] for t in result["tasks"]] == ["baseline"]
    run = next((tmp_path / "eval").rglob("run.json"))
    assert "skills" not in json.loads(run.read_text()) and not (run.parent / "artifacts" / "skills.json").exists()
    assert {p.relative_to(library): p.read_bytes() for p in library.rglob("*") if p.is_file() and p.name != ".lock"} == before
    assert not (library / "experience.jsonl").exists()


def test_learn_records_nothing_for_a_switched_off_library(tmp_path):
    from .test_experience import call, write_run
    run = write_run(tmp_path / "run", "offrun01", call("planner", "plan.start", "plan:r0", violations=["unseen_target"]))
    library = tmp_path / "off"
    store.configure(library, "off")
    revision = store.load(library).revision
    journal = len(store.journal(library))
    result = learn.learn(library, run_dirs=[run], propose=lambda _: pytest.fail("A switched-off library proposes nothing"))
    assert result == {"schema": 1, "revision": revision, "mode": "off", "ingested": 0, "promoted": [], "retired": [], "gaps": [],
                      "admitted": [], "rejected": [], "skipped": "mode off"}
    assert not (library / "experience.jsonl").exists()
    assert store.load(library).revision == revision and len(store.journal(library)) == journal
    # Without library.json (recording only) the run is ingested and nothing is materialised.
    recording = tmp_path / "recording"
    result = learn.learn(recording, run_dirs=[run])
    assert result["ingested"] == 1 and result["skipped"] == "no learner model"
    assert len(store.records(recording)) == 1 and not (recording / "library.json").exists()

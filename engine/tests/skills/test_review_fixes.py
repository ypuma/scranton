"""Defects found by an independent review: observe periods, revise scope, prompt-sized admission, a run ending after
off, rare trials, rollback and mode, proposed skills holding their situation, the learner's parent guard and a switch
to off mid-cycle."""
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

from scranton_pipeline.agents import prompts
from scranton_pipeline.config import SkillsConfig
from scranton_pipeline.demo.fixture import config
from scranton_pipeline.observability import _rows
from scranton_pipeline.skills import assess, experience, learn, runtime, store
from scranton_pipeline.skills.assess import Policy, decide
from scranton_pipeline.skills.model import Library, SkillProposal

from .conftest import make_record, make_skill, seed
from .test_assess import write_records
from .test_experience import call, write_run
from .test_learn import GOOD, failing_runs, open_gap, proposal, rejected_rows

ROOT = Path(__file__).resolve().parents[3]
SKILL = "read-first-abc123"
SIGNAL = "violation:unseen_target"


def records(arms_by_index, *, mode=None, start=1, hit=lambda i: False):
    rows = []
    for i, arm in enumerate(arms_by_index):
        row = make_record(f"run{start + i:05d}", arms={SKILL: arm}, hit=hit(i), seq=start + i)
        if mode is not None:
            row["mode"] = mode
        rows.append(row)
    return rows


# 1. Observe-period runs judge no skill.

def test_experience_records_the_pinned_mode(tmp_path):
    run = write_run(tmp_path / "observed", "obsv0001", call("planner", "plan.start", "plan:r0"), arms={SKILL: "control"})
    (run / "artifacts" / "skills.json").write_text(json.dumps({"arms": {SKILL: "control"}, "mode": "observe"}))
    assert experience.extract(run)["mode"] == "observe"
    plain = write_run(tmp_path / "plain", "plain001", call("planner", "plan.start", "plan:r0"), arms={SKILL: "control"})
    assert "mode" not in experience.extract(plain)


def test_observe_period_runs_are_no_opportunities(tmp_path):
    library = tmp_path / "lib"
    seed(library, make_skill(), mode="observe")
    cfg = SkillsConfig(enabled=True, library=str(library))
    observed = [runtime.assign(store.load(library), f"run{i:05d}", cfg)[SKILL] for i in range(40)]
    assert set(observed) == {"control"}
    write_records(library, records(observed, mode="observe", hit=lambda i: True))
    assert assess.apply(library) == {"promoted": [], "retired": [], "revision": 1}
    skill = store.load(library).get(SKILL)
    assert skill.status == "trial" and skill.evidence["treatment"]["n"] == skill.evidence["control"]["n"] == 0
    # Back in auto: only runs of the auto period are compared.
    store.configure(library, "auto")
    write_records(library, records(["treatment", "control"] * 5, mode="auto", start=41, hit=lambda i: i % 2 == 1))
    assert assess.apply(library)["promoted"] == [SKILL]
    evidence = store.load(library).get(SKILL).evidence
    assert evidence["treatment"] == {"n": 5, "clean": 5, "ok": 5} and evidence["control"] == {"n": 5, "clean": 0, "ok": 5}


def test_records_without_a_mode_still_count_and_observe_records_still_raise_gaps():
    skill = make_skill()
    legacy = records(["control"] * 40)
    assert decide(skill, legacy)[:2] == ("retire", "no_measurable_effect")
    observed = [make_record(f"run{i:05d}", hit=True, seq=i + 1) | {"mode": "observe"} for i in range(5)]
    found = assess.gaps(Library(), observed)
    assert [(g["situation"], g["signal"], g["hits"]) for g in found] == [("plan.start", SIGNAL, 5)]


# 2. A revise supersedes only skills that own the gap's target.

def test_revise_may_only_supersede_skills_with_the_gaps_target(tmp_path):
    library = tmp_path / "lib"
    x = make_skill("skill-x-aaaaaa", status="active", body="Body X.")
    z = make_skill("skill-z-bbbbbb", status="active", signal="next:plan.repair", title="Valid checks", body="Only name configured checks.")
    # Shown in plan.start but measured elsewhere: before the fix it was eligible as well.
    elsewhere = make_skill("skill-w-cccccc", status="active", situation="plan.start", measured_in="implement.start",
                           title="Plan for the implementer", body="List context files.")
    # Same target, shown in another situation: replaced along with x.
    twin = make_skill("skill-t-dddddd", status="active", situation="plan.context", measured_in="plan.start",
                      title="Read early", body="Read while gathering context.")
    seed(library, x, z, elsewhere, twin)
    gap = {"kind": "revise", "situation": "plan.start", "signal": SIGNAL, "skill": x.id, "runs": 5, "hits": 5, "rate": 1.0}
    for extra in (z.id, elsewhere.id):
        out = learn.admit(library, gap, SkillProposal(action="revise", supersedes=[x.id, extra], title="Read v2",
                                                      body=f"Read every file first ({extra}).", rationale="r"), None)
        assert out["rejected"]["reason"] == "supersedes" and extra in out["rejected"]["diagnostics"][0]
    out = learn.admit(library, gap, SkillProposal(action="revise", supersedes=[twin.id], title="Read v2",
                                                  body="Read every file first.", rationale="r"), None)
    assert out["rejected"]["reason"] == "supersedes"
    out = learn.admit(library, gap, SkillProposal(action="revise", supersedes=[x.id, twin.id], title="Read v2",
                                                  body="Read each file you will change first.", rationale="r"), None)
    assert out["status"] == "trial"
    assert store.load(library).get(out["admitted"]).supersedes == [x.id, twin.id]


# 3. Skills are measured the way prompts are.

def test_admission_and_prompts_measure_the_same_bytes(tmp_path):
    library = tmp_path / "lib"
    seed(library)
    gap = {"kind": "create", "situation": "plan.start", "signal": SIGNAL, "runs": 5, "hits": 5, "rate": 1.0}
    wide = "计划前先读取要修改的每个文件。" * 26
    # The raw text fits 1500 bytes; JSON-escaped in its prompt block it does not.
    assert len(runtime.HEADER.encode()) + len(f"\n- [x] Read first: {wide}".encode()) < 1500
    out = learn.admit(library, gap, SkillProposal(action="create", title="Read first", body=wide, rationale="r"), None)
    assert out["rejected"]["reason"] == "too_long"
    cfg = config(tmp_path, sandbox="host").model_copy(update={"skills": SkillsConfig(enabled=True, library=str(library))})
    narrow = "Read every file you will change before planning. " * 11
    out = learn.admit(library, gap, SkillProposal(action="create", title="Read first", body=narrow[:590], rationale="r"), None)
    pinned = runtime.pin(store.load(library), "run00001", SkillsConfig(enabled=True, library=str(library), force=True))
    text, ids = runtime.text(pinned, "plan.start", cfg.skills.max_bytes)
    assert ids == [out["admitted"]] and runtime.size(text) <= cfg.skills.max_bytes
    prompt = prompts.bounded("planner", {"task": "t"}, [], cfg, skills=(text, ids))
    assert prompt.skills == ids and prompt.skills_bytes == runtime.size(text)
    assert prompt.user.endswith(runtime.block(text))


def test_consolidation_is_raised_when_skills_no_longer_fit_their_prompt_block():
    body = "先读取文件。" * 30
    members = [make_skill(f"wide-skill-{i}", status="active", signal=f"next:plan.{name}", title="Read first", body=body)
               for i, name in enumerate(("repair", "context"))]
    raw = len(runtime.HEADER.encode()) + sum(len(f"\n- [{s.id}] {s.title}: {s.body}".encode()) for s in members)
    assert raw <= 1500 < runtime.size(runtime.render(members, 10**6)[0])
    found = assess.gaps(Library(skills=members), [])
    assert [(g["kind"], g["skills"]) for g in found] == [("consolidate", ["wide-skill-0", "wide-skill-1"])]


# 4. A run that ends after the library was switched off changes nothing.

def test_a_run_finishing_after_off_records_and_decides_nothing(pipeline):
    skill = make_skill()
    seed(pipeline.library, skill)
    write_records(pipeline.library, [make_record(f"old{i:05d}", arms={skill.id: "control"}, seq=i + 1) for i in range(39)])
    status = pipeline.start("offrun0001")
    assert status.status == "awaiting_approval"
    store.configure(pipeline.library, "off")
    assert pipeline.finish(status).status == "succeeded"
    assert len(store.records(pipeline.library)) == 39 and store.load(pipeline.library).get(skill.id).status == "trial"
    assert [r["action"] for r in store.journal(pipeline.library)] == ["add", "configure"]
    events = [json.loads(line)["type"] for line in (pipeline.root / "offrun0001" / "events.jsonl").read_text().splitlines()]
    assert "skills_updated" not in events and "warning" not in events


# 5. A trial ends even when its situation is rare.

def rare(total, *, skill_id=SKILL, every=15, hit=lambda run: False):
    rows = []
    for run in range(1, total + 1):
        chance = run % every == 0
        rows.append(make_record(f"r{run:06d}", arms={skill_id: "treatment" if (run // every) % 2 else "control"}, seq=run,
                                situation="implement.review_changes" if chance else "plan.start",
                                signal="next:implement.checks_failed", hit=chance and hit(run)))
    return rows[-experience.KEEP_RECORDS:]


def test_a_rare_trial_is_retired_after_max_trial_age():
    assert assess.DEFAULT.max_trial_age < experience.KEEP_RECORDS
    skill = make_skill(situation="implement.review_changes", signal="next:implement.checks_failed")
    rows = rare(399)
    assert decide(skill, rows)[:2] == ("keep", "")
    decision, reason, evidence = decide(skill, rare(400))
    assert (decision, reason) == ("retire", "too_rare") and evidence["treatment"]["n"] + evidence["control"]["n"] == 26
    # Pruned to the newest 500 records the decision stays the same.
    assert decide(skill, rare(3000))[:2] == ("retire", "too_rare")
    assert decide(skill.model_copy(update={"changed_at": 2601}), rare(3000))[:2] == ("keep", "")
    assert decide(skill.model_copy(update={"locked": True}), rare(400))[:2] == ("keep", "locked")


def test_a_rare_consolidation_is_promoted_on_noninferiority():
    merge = make_skill(situation="implement.review_changes", signal="next:implement.checks_failed", goal="consolidate")
    assert decide(merge, rare(400))[:2] == ("promote", "noninferior")
    # Two treatment runs hit, no control run: undecided at the looks, below non-inferiority on all opportunities.
    assert decide(merge, rare(400, hit=lambda run: run in {15, 45}))[:2] == ("retire", "too_rare")
    # Fewer than min_arm opportunities in an arm.
    assert decide(merge, rare(400, every=60))[:2] == ("retire", "too_rare")
    assert decide(merge, rare(400), Policy(max_trial_age=401))[:2] == ("keep", "")


# 6. A rollback never changes the mode.

def test_rollback_keeps_the_current_mode(tmp_path):
    library = tmp_path / "lib"
    store.configure(library, "off")
    rolled = store.rollback(library)
    assert rolled.settings.mode == "off" and rolled.revision == 2 and (library / "library.json").exists()
    other = tmp_path / "other"
    seed(other, make_skill())
    store.disable(other, SKILL)
    store.configure(other, "observe")
    rolled = store.rollback(other, 1)
    assert rolled.get(SKILL).status == "trial" and rolled.settings.mode == "observe"


# 7. A proposed skill occupies its situation and target.

def test_a_proposed_skill_holds_its_situation(tmp_path):
    library = tmp_path / "lib"
    seed(library, mode="propose")
    first = {"kind": "create", "situation": "plan.start", "signal": SIGNAL, "runs": 5, "hits": 5, "rate": 1.0}
    held = learn.admit(library, first, proposal(), None)
    assert held["status"] == "proposed"
    second = {**first, "signal": "next:plan.repair"}
    out = learn.admit(library, second, proposal(title="Name only configured checks", body="Name only configured checks."), None)
    assert out["rejected"]["reason"] == "library_caps" and "plan.start" in out["rejected"]["diagnostics"][0]
    current = store.load(library)
    assert "plan.start" in assess.trial_situations(current)
    prompt = json.loads(learn.learner_prompt(current, {**second, "contrast": {}, "details": []}))
    assert {s["id"] for s in prompt["situations"] if s.get("taken")} == {"plan.start"}
    rows = [make_record(f"run{i:05d}", hit=True, seq=i + 1, signal="next:plan.repair") for i in range(5)]
    assert assess.gaps(current, rows) == []
    store.approve(library, held["admitted"])
    assert store.load(library).get(held["admitted"]).status == "trial"


# 8. The learner's parent guard.

def test_a_stop_after_the_gate_admits_nothing(tmp_path):
    library = tmp_path / "lib"
    failing_runs(library)
    gap = open_gap(library)
    flag = {"stop": False}

    def gate(current, candidate):
        flag["stop"] = True
        return True, []
    out = learn.admit(library, gap, proposal(), gate, stopped=lambda: flag["stop"])
    assert out == {"skipped": "stopped"} and store.load(library).skills == [] and rejected_rows(library) == []
    rollouts = []
    stopping = learn.PackGate(lambda lib, path: rollouts.append(path) or {}, tmp_path / "gate", lambda: True)
    with pytest.raises(learn.LearnerStopped):
        stopping(Library(), Library())
    assert rollouts == []


def learner_command(tmp_path, marker):
    script = tmp_path / "blocking_learner.py"
    script.write_text("import pathlib, sys, time\npathlib.Path(sys.argv[1]).write_text('called')\ntime.sleep(120)\n")
    cfg = {"models": {"planner": {"provider": "command", "model": "learner", "structured_output": "json_text",
                                  "command": [sys.executable, str(script), str(marker)]},
                      **{r: {"provider": "scripted", "model": "m", "script_path": str(tmp_path / "unused.json")}
                         for r in ("implementer", "reviewer")}}, "allow_no_checks": True}
    path = tmp_path / "learner-config.json"
    path.write_text(json.dumps(cfg))
    return path


def test_a_guarded_learner_stops_when_its_parent_goes(tmp_path):
    library = tmp_path / "lib"
    runs = [write_run(tmp_path / f"run{i}", f"guard00{i}", call("planner", "plan.start", "plan:r0", violations=["unseen_target"]))
            for i in range(3)]
    marker = tmp_path / "called"
    cfg = learner_command(tmp_path, marker)
    scratch = ROOT / ".scratch" / "pipeline"
    env = {**os.environ, "PYTHONPATH": str(ROOT / "engine" / "src"), "PYTHONPYCACHEPREFIX": str(scratch / "bytecode"),
           "TEMP": str(scratch / "tmp"), "TMP": str(scratch / "tmp"), "TMPDIR": str(scratch / "tmp")}
    args = [sys.executable, "-m", "scranton_pipeline", "skills", "learn", "--library", str(library),
            *[a for run in runs for a in ("--run-dir", str(run))], "--config", str(cfg), "--learner", "planner",
            "--real-calls", "--gate", "none", "--parent-guard"]
    process = subprocess.Popen(args, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        deadline = time.monotonic() + 60
        while not marker.exists() and process.poll() is None and time.monotonic() < deadline:
            time.sleep(0.05)
        assert marker.exists(), process.communicate(timeout=10)
        # The parent goes away: its end of the stdin pipe closes while the learner call is in flight.
        assert process.stdin is not None
        process.stdin.close()
        out, err = process.communicate(timeout=30)
    finally:
        if process.poll() is None:
            process.kill()
            process.communicate()
    assert process.returncode == 5, (out, err)
    result = json.loads(out)
    assert result["skipped"] == "stopped" and result["admitted"] == [] and result["rejected"] == []
    assert result["ingested"] == 3 and store.load(library).skills == [] and rejected_rows(library) == []
    assert [(r["action"], r["reason"]) for r in store.journal(library)] == [("learn_skipped", "stopped")]


# 9. No learner call after the library was switched off mid-cycle.

def test_no_learner_call_after_a_switch_to_off(tmp_path, monkeypatch):
    library = tmp_path / "lib"
    failing_runs(library)
    original = learn.learner_prompt

    def switching(*args, **kwargs):
        store.configure(library, "off")
        return original(*args, **kwargs)
    monkeypatch.setattr(learn, "learner_prompt", switching)
    calls = []
    result = learn.learn(library, propose=lambda user: calls.append(user) or SkillProposal.model_validate(GOOD))
    assert result["skipped"] == "mode off" and result["mode"] == "off" and calls == []
    assert rejected_rows(library) == [] and [r["action"] for r in store.journal(library)] == ["configure"]
    assert _rows(library / "rejected.jsonl") == []

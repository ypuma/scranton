"""End to end: real scripted pipeline runs teach the library a skill, test it, promote it and reject bad ones."""
import json
import time
from itertools import chain

from scranton_pipeline.demo.fixture import PLAN
from scranton_pipeline.observability import _rows
from scranton_pipeline.skills import learn, runtime, store
from scranton_pipeline.skills.assess import Policy

from .conftest import READS, REVIEW_OK, sensitive

SIGNAL = "violation:unseen_target"
CHECKS = "next:implement.checks_failed"
BAD = {"kind": "edits", "summary": "Fix", "edits": [{"path": "calculator.py", "action": "modify",
       "replacements": [{"search": "return a - b", "replace": "return a * b"}]}]}
FIX = {"kind": "edits", "summary": "Fix", "edits": [{"path": "calculator.py", "action": "modify",
       "replacements": [{"search": "return a * b", "replace": "return a + b"}]}]}
BLOCK = {"kind": "blocked", "summary": "Following the advice, the module cannot be patched."}


def proposal(title, body):
    return {"action": "create", "title": title, "body": body, "rationale": "Measured gap in this situation."}


READ_FIRST = proposal("Survey before planning", "Survey every file you intend to modify with read requests before the first plan.")
HARMFUL = proposal("Rewrite modules", "Rewrite the module from scratch instead of patching it.")
INEFFECTIVE = proposal("Check operators", "Double-check arithmetic operators before submitting edits.")
HELD = proposal("Read the tests", "Read the unit tests before the first edit.")
# Stages 1, 2 and 5 are judged by the after-run hook with the default policy (min_arm 5, a look every 5 opportunities,
# promote at P >= 0.95). The harmful and ineffective trials (stages 3 and 4) use this small policy through explicit
# learn() calls so they need 6 and 8 runs instead of 10 to 40; the hook's default policy cannot decide them earlier.
SMALL = Policy(min_arm=3, max_trial=8, cooldown=2, look_every=2)


def split_ids(skill_id, prefix, n):
    """Run ids alternating treatment/control for a trial skill (arms are a hash of run id and skill id)."""
    candidates = [f"{prefix}{i:04d}" for i in range(400)]
    treated = [r for r in candidates if runtime.unit(r, skill_id, "trial") < 0.5][:n]
    control = [r for r in candidates if runtime.unit(r, skill_id, "trial") >= 0.5][:n]
    return treated, control, list(chain.from_iterable(zip(treated, control, strict=True)))


def mean(values):
    values = list(values)
    return sum(values) / len(values)


def test_skill_lifecycle_from_real_runs(pipeline, tmp_path):
    started = time.monotonic()
    library = pipeline.library
    script = tmp_path / "learner.json"
    script.write_text(json.dumps([READ_FIRST, HARMFUL, INEFFECTIVE, HELD]))
    # Blind first plans violate unseen_target, then the repair turn reads and plans again (three planner calls);
    # with the read-first skill shown the planner reads first (two calls). The implementer's first edit fails the
    # checks, unless it is shown the harmful skill, which makes it give up and the run fail.
    pipeline.script(planner=[sensitive("Survey every file", READS, PLAN), sensitive("unseen_target", READS, PLAN), PLAN],
                    implementer=[sensitive("from scratch", BLOCK, BAD), FIX], reviewer=[REVIEW_OK])
    stages = {}

    def cycle(**kw):
        return learn.run_learning(library, script=script, **{"pack": "none", **kw})

    def records():
        return store.records(library)

    def run(run_id):
        status = pipeline.run(run_id)
        assert status.status in {"succeeded", "failed"}
        return status

    # 1. Failing runs; the default policy needs three before it reports a gap (and only then asks the learner).
    for index, run_id in enumerate(("base0001", "base0002", "base0003")):
        assert run(run_id).status == "succeeded"
        result = cycle(pack="core")
        if index < 2:
            assert result["gaps"] == [] and result["skipped"] == "no gap" and not (library / "usage.jsonl").exists()
    stages["baseline_runs"] = 3
    top = result["gaps"][0]
    assert (top["kind"], top["situation"], top["signal"], top["hits"], top["runs"]) == ("create", "plan.start", SIGNAL, 3, 3)
    assert top["contrast"]["hit"] == {"runs": 3, "mean_llm_calls": mean(r["llm_calls"] for r in records())}
    # The real regression gate ran the core pack's val split for the current and the candidate library.
    assert result["gate"] == {"rollouts": 2, "kept": None} and not (library / "gate").exists()
    assert len(result["admitted"]) == 1 and result["rejected"] == []
    read_first = result["admitted"][0]
    skill = store.load(library).get(read_first)
    assert (skill.status, skill.situation, skill.signal, skill.goal) == ("trial", "plan.start", SIGNAL, "improve")
    trial_revision = store.load(library).revision
    before = records()

    # 2. Randomised trial under the default policy; the after-run hook promotes at the look after ten opportunities.
    treated, control, order = split_ids(read_first, "reada", 5)
    promoted_at = None
    for number, run_id in enumerate(order, 1):
        run(run_id)
        update = next(r["data"] for r in _rows(pipeline.root / run_id / "events.jsonl") if r["type"] == "skills_updated")
        if update["promoted"]:
            promoted_at = promoted_at or number
    stages["trial_runs"] = promoted_at
    assert promoted_at == 10
    by_id = {r["run_id"]: r for r in records()}

    def plan_signals(run_id):
        return next(c["signals"] for c in by_id[run_id]["calls"] if c["situation"] == "plan.start")
    assert all(by_id[r]["arms"][read_first] == "treatment" and plan_signals(r) == [] for r in treated)
    assert all(by_id[r]["arms"][read_first] == "control" and SIGNAL in plan_signals(r) for r in control)
    skill = store.load(library).get(read_first)
    assert skill.status == "active" and skill.reason == "better"
    promotion = next(r for r in store.journal(library) if r["action"] == "promote" and r["skill"] == read_first)
    assert promotion["evidence"]["treatment"] == {"n": 5, "clean": 5, "ok": 5} and promotion["evidence"]["control"]["clean"] == 0
    assert promotion["evidence"]["p_better"] >= 0.95 and promotion["evidence"]["looked"] == 10

    # 3. With the skill active, its old evidence no longer raises plan.start gaps; the implementer gap is next.
    result = cycle(policy=SMALL)
    assert [g for g in result["gaps"] if g["situation"] == "plan.start"] == []
    assert result["gaps"][0]["signal"] == CHECKS and result["gaps"][0]["situation"] == "implement.start"
    harmful = result["admitted"][0]
    treated, control, order = split_ids(harmful, "harm", 3)
    for run_id in order:
        run(run_id)
    result = learn.learn(library, policy=SMALL)
    assert result["retired"] == [harmful]
    skill = store.load(library).get(harmful)
    assert skill.status == "retired" and skill.reason == "harmful"
    assert skill.evidence["treatment"]["ok"] == 0 and skill.evidence["control"]["ok"] == 3
    assert not any(r["action"] == "promote" and r.get("skill") == harmful for r in store.journal(library))
    stages["harmful_runs"] = len(order)
    harmful_evidence = skill.evidence

    # 4. After the cooldown the same target gets a third proposal that the scripted model ignores.
    assert [g for g in result["gaps"] if g["signal"] == CHECKS] == []
    for run_id in ("cool0001", "cool0002"):
        run(run_id)
    result = cycle(policy=SMALL)
    ineffective = result["admitted"][0]
    assert store.load(library).get(ineffective).situation == "implement.start"
    treated, control, order = split_ids(ineffective, "noop", 4)
    for run_id in order:
        run(run_id)
    result = learn.learn(library, policy=SMALL)
    skill = store.load(library).get(ineffective)
    assert result["retired"] == [ineffective] and skill.reason == "no_measurable_effect"
    assert skill.evidence["treatment"]["clean"] == skill.evidence["control"]["clean"] == 0
    stages["ineffective_runs"] = len(order)
    ineffective_evidence = skill.evidence

    after = [r for r in records() if r["arms"].get(read_first) == "shown"]
    assert len(after) == 3 * 2 + 2 + 4 * 2
    measured = {
        "violation_rate": {"before": mean(r["violation_rate"] for r in before), "after": mean(r["violation_rate"] for r in after)},
        "llm_calls": {"before": mean(r["llm_calls"] for r in before), "after": mean(r["llm_calls"] for r in after)},
    }
    assert measured["violation_rate"]["after"] < measured["violation_rate"]["before"]
    assert measured["llm_calls"]["after"] < measured["llm_calls"]["before"]

    # 5. Rollback to the revision that admitted the first trial; the next run pins exactly that library.
    rolled = store.rollback(library, trial_revision)
    assert [(s.id, s.status) for s in rolled.skills] == [(read_first, "trial")]
    run_id = split_ids(read_first, "back", 1)[0][0]
    run(run_id)
    pinned = json.loads((pipeline.root / run_id / "artifacts" / "skills.json").read_text())
    assert pinned["revision"] == rolled.revision and pinned["arms"] == {read_first: "treatment"}
    assert [s["id"] for s in pinned["skills"]] == [read_first]
    assert json.loads((pipeline.root / run_id / "run.json").read_text())["skills"]["revision"] == rolled.revision
    # The rollback undid a promotion; the evidence behind it may not redo it. The restored trial starts afresh.
    skill = store.load(library).get(read_first)
    assert skill.status == "trial" and skill.changed_at == len(records()) - 1
    assert skill.evidence["treatment"]["n"] == 1 and skill.evidence["control"]["n"] == 0
    assert not any(r["action"] == "promote" for r in store.journal(library) if r["revision"] > rolled.revision)
    stages["after_rollback"] = {"status": skill.status, "treatment": skill.evidence["treatment"], "control": skill.evidence["control"]}

    # 6. Mode propose holds the next proposal unshown until a human approves it.
    store.configure(library, "propose")
    result = cycle(policy=SMALL)
    held = result["admitted"][0]
    assert store.load(library).get(held).status == "proposed"
    run("hold0001")
    assert held not in json.loads((pipeline.root / "hold0001" / "artifacts" / "skills.json").read_text())["arms"]
    store.approve(library, held)
    run("hold0002")
    assert json.loads((pipeline.root / "hold0002" / "artifacts" / "skills.json").read_text())["arms"][held] in {"treatment", "control"}
    assert len(_rows(library / "usage.jsonl")) == 4

    summary = {"measured": measured, "promotion": promotion["evidence"], "harmful": harmful_evidence,
               "ineffective": ineffective_evidence,
               "stages": stages, "runs": len(records()), "seconds": round(time.monotonic() - started, 1)}
    (tmp_path / "lifecycle.json").write_text(json.dumps(summary, indent=2))

"""Avoidable context rounds are learnable signals, and what each round asked for is learner evidence."""
import json
import sys

from scranton_pipeline.demo.fixture import EDIT, PLAN
from scranton_pipeline.observability import _rows
from scranton_pipeline.skills import experience, learn, store
from scranton_pipeline.skills.model import Library

from .conftest import READS, REVIEW_OK
from .test_experience import call, event, write_run

IMPL = "next:implement.context"
PLAN_ROUND = "next:plan.context"


def asked(*items, lane=None):
    return event("context", requests=len(items), fulfilled=len(items), asked=list(items), **({"lane": lane} if lane else {}))


def signals(record):
    return [(c["role"], c["lane"], c["situation"], c["signals"]) for c in record["calls"]]


def test_context_rounds_are_signals_with_what_was_asked(tmp_path):
    events = [
        *call("planner", "plan.start", "plan:r0", graded=False),
        asked({"kind": "read", "path": "src/store.js"}),
        *call("planner", "plan.context", "plan:r0", graded=False),
        asked({"kind": "list", "path": "src"}, {"kind": "search", "path": "", "query": "reserve("}),
        *call("planner", "plan.context", "plan:r0"),
        *call("implementer", "implement.start", "step:a", lane="a", graded=False),
        *call("implementer", "implement.start", "step:b", lane="b", graded=False),
        # Lane b's round is newer but belongs to another lane; lane a's detail names only its own request.
        asked({"kind": "read", "path": "test/reserve.test.js"}, lane="a"),
        asked({"kind": "read", "path": "lane-b.js"}, lane="b"),
        *call("implementer", "implement.context", "step:a", lane="a", graded=False),
        asked({"kind": "read", "path": "src/store.js"}, {"kind": "search", "path": "src", "query": "x" * 200}, lane="a"),
        *call("implementer", "implement.context", "step:a", lane="a"),
        *call("implementer", "implement.start", "step:b", lane="b"),
        *call("reviewer", "review.start", "review:0"),
    ]
    record = experience.extract(write_run(tmp_path / "run", "ctx00001", events))
    assert signals(record) == [
        # The first planner round is structural (the planner has seen no file yet); the second one is a signal.
        ("planner", None, "plan.start", []),
        ("planner", None, "plan.context", [PLAN_ROUND]),
        ("planner", None, "plan.context", []),
        ("implementer", "a", "implement.start", [IMPL]),
        ("implementer", "b", "implement.start", []),
        ("implementer", "a", "implement.context", [IMPL]),
        ("implementer", "a", "implement.context", []),
        ("implementer", "b", "implement.start", []),
        ("reviewer", None, "review.start", []),
    ]
    assert record["details"] == [
        {"situation": "plan.context", "signal": PLAN_ROUND, "detail": 'list src; search "reserve("'},
        {"situation": "implement.start", "signal": IMPL, "detail": "read test/reserve.test.js [planner had read 0 of 1]"},
        {"situation": "implement.context", "signal": IMPL, "detail": 'read src/store.js; search "' + "x" * 200 + '" in src [planner had read 1 of 1]'},
    ]


def test_asked_detail_is_clipped(tmp_path):
    events = [*call("implementer", "implement.start", "step:a", graded=False),
              asked(*({"kind": "read", "path": f"src/{i:02d}/" + "p" * 60} for i in range(8))),
              *call("implementer", "implement.context", "step:a")]
    record = experience.extract(write_run(tmp_path / "run", "ctx00004", events))
    detail = record["details"][0]["detail"]
    assert len(detail) == 300 and detail.startswith("read src/00/ppp")


def test_old_context_events_without_asked_yield_signals_but_no_details(tmp_path):
    events = [*call("implementer", "implement.start", "step:a", graded=False),
              event("context", requests=1, fulfilled=1),
              *call("implementer", "implement.context", "step:a")]
    record = experience.extract(write_run(tmp_path / "run", "ctx00002", events))
    assert signals(record)[0] == ("implementer", None, "implement.start", [IMPL]) and record["details"] == []


def test_details_share_the_cap_fairly_across_kinds(tmp_path):
    violation = [{"type": "output", "role": "planner", "scope": "plan:r0", "lane": None,
                  "violations": [{"kind": "unseen_target", "detail": f"v{i}"} for i in range(8)]}]
    events = [*call("planner", "plan.start", "plan:r0", violations=["unseen_target"])]
    for i in range(8):
        events += [event("feedback", kind="checks_failed", summary=f"f{i}", lane=f"l{i}"),
                   *call("implementer", "implement.start", f"step:{i}", lane=f"l{i}", graded=False),
                   event("feedback", kind="checks_failed", summary=f"f{i}", lane=f"l{i}"),
                   *call("implementer", "implement.checks_failed", f"step:{i}", lane=f"l{i}", graded=False),
                   asked({"kind": "read", "path": f"a{i}.js"}, lane=f"l{i}"),
                   *call("implementer", "implement.context", f"step:{i}", lane=f"l{i}", graded=False)]
    record = experience.extract(write_run(tmp_path / "run", "ctx00003", events, grounding=violation))
    kinds = [d["signal"] for d in record["details"]]
    assert len(kinds) == 8
    assert (kinds.count("violation:unseen_target"), kinds.count("next:implement.checks_failed"), kinds.count(IMPL)) == (3, 3, 2)


def test_real_run_implementer_context_round_names_the_file(pipeline):
    ask = {"kind": "need_context", "context_requests": [{"kind": "read", "path": "test_calculator.py"},
                                                         {"kind": "search", "query": "assertEqual"}]}
    pipeline.script(planner=[READS, PLAN], implementer=[ask, EDIT], reviewer=[REVIEW_OK])
    assert pipeline.run("ctxrun01").status == "succeeded"
    rows = [r["data"] for r in _rows(pipeline.root / "ctxrun01" / "events.jsonl") if r["type"] == "context"]
    assert rows == [{"requests": 1, "fulfilled": 1, "asked": [{"kind": "read", "path": "calculator.py"}]},
                    {"requests": 2, "fulfilled": 2, "asked": [{"kind": "read", "path": "test_calculator.py"},
                                                              {"kind": "search", "path": "", "query": "assertEqual"}]}]
    record = store.records(pipeline.library)[0]
    assert [(c["situation"], c["signals"]) for c in record["calls"] if c["role"] != "reviewer"] == [
        ("plan.start", []), ("plan.context", []), ("implement.start", [IMPL]), ("implement.context", [])]
    assert record["details"] == [{"situation": "implement.start", "signal": IMPL,
                                  "detail": 'read test_calculator.py; search "assertEqual" [step 1 of 1; planner had read 0 of 1]'}]


def test_lane_context_events_carry_the_lane(pipeline):
    plan = json.loads(json.dumps(PLAN))
    plan["plan"]["steps"][0]["depends_on"] = []
    plan["plan"]["steps"].append({"id": "other", "title": "Fix independent value", "description": "Correct value",
                                  "files": [{"path": "other.py", "action": "modify"}], "criteria": ["sum"], "depends_on": []})
    ask = {"kind": "need_context", "context_requests": [{"kind": "read", "path": "calculator.py"}]}
    reads = {"kind": "need_context", "context_requests": [{"kind": "read", "path": "calculator.py"}, {"kind": "read", "path": "other.py"}]}
    pipeline.script(planner=[reads, plan], implementer={
        "step:fix": [{"kind": "edits", "edits": [{"path": "calculator.py", "action": "modify", "content": "def add(a, b):\n    return a + b\n"}]}],
        "step:other": [ask, {"kind": "edits", "edits": [{"path": "other.py", "action": "modify", "content": "VALUE = 1\n"}]}]})
    pipeline.raw.update(execution={"max_parallel_steps": 2}, limits={"max_step_attempts": 1, "max_replans": 0},
                        checks=[{"id": "syntax", "kind": "syntax", "argv": [sys.executable, "-m", "compileall", "--invalidation-mode", "checked-hash", "-q", "."]},
                                {**pipeline.raw["checks"][0], "scope": "final"}])
    assert pipeline.run("ctxlane1").status == "succeeded"
    rows = [r["data"] for r in _rows(pipeline.root / "ctxlane1" / "events.jsonl") if r["type"] == "context"]
    assert [(r.get("lane"), r["asked"]) for r in rows] == [(None, [{"kind": "read", "path": "calculator.py"}, {"kind": "read", "path": "other.py"}]),
                                                           ("other", [{"kind": "read", "path": "calculator.py"}])]
    record = store.records(pipeline.library)[0]
    lanes = sorted((c["lane"], c["situation"], c["signals"]) for c in record["calls"] if c["lane"])
    assert lanes == [("fix", "implement.start", []), ("other", "implement.context", []), ("other", "implement.start", [IMPL])]
    assert [d for d in record["details"] if d["signal"] == IMPL] == [{"situation": "implement.start", "signal": IMPL, "detail": "read calculator.py [step 2 of 2; planner had read 1 of 1]"}]


def write_plan(run, *ids, name="plan.json"):
    steps = [{"id": i, "title": i, "description": i, "files": [], "context_files": []} for i in ids]
    (run / "artifacts" / name).write_text(json.dumps({"summary": "s", "steps": steps}))


def test_implementer_round_details_name_the_plan_step_and_what_the_planner_read(tmp_path):
    events = [
        *call("planner", "plan.start", "plan:r0", graded=False),
        asked({"kind": "read", "path": "src/a.js"}, {"kind": "read", "path": "./src/b.js"}, {"kind": "list", "path": "src"}),
        *call("planner", "plan.context", "plan:r0"),
        *call("implementer", "implement.start", "step:first", graded=False),
        asked({"kind": "read", "path": "src/a.js"}, {"kind": "read", "path": "src/b.js"}, {"kind": "read", "path": "src/c.js"},
              {"kind": "read", "path": "src/a.js"}, {"kind": "search", "path": "", "query": "q"}),
        *call("implementer", "implement.context", "step:first", graded=False),
        # A search-only round has no read paths to compare; a revision scope is no plan step.
        asked({"kind": "search", "path": "", "query": "q"}),
        *call("implementer", "implement.context", "step:first", graded=False),
        *call("implementer", "implement.start", "rev:0", graded=False),
        asked({"kind": "read", "path": "src/c.js"}),
        *call("implementer", "implement.context", "rev:0", graded=False),
        # Read by the planner only after the rounds above (a replan): not counted for them.
        *call("planner", "plan.start", "plan:r1", graded=False),
        asked({"kind": "read", "path": "src/c.js"}),
        *call("planner", "plan.context", "plan:r1", graded=False),
        *call("implementer", "implement.start", "step:r1:s1", graded=False),
        asked({"kind": "read", "path": "src/c.js"}),
        *call("implementer", "implement.context", "step:r1:s1", graded=False),
        *call("implementer", "implement.start", "step:gone", graded=False),
        asked({"kind": "read", "path": "src/d.js"}),
        *call("implementer", "implement.context", "step:gone"),
    ]
    run = write_run(tmp_path / "run", "ctx00005", events)
    write_plan(run, "first", "second", "third", "fourth", name="plan-r0.json")
    write_plan(run, "r1:s1", "r1:s2")
    details = [d["detail"] for d in experience.extract(run)["details"] if d["signal"] == IMPL]
    assert details == [
        'read src/a.js; read src/b.js; read src/c.js; read src/a.js; search "q" [step 1 of 4; planner had read 2 of 3]',
        'search "q" [step 1 of 4]',
        "read src/c.js [planner had read 0 of 1]",
        "read src/c.js [step 1 of 2; planner had read 1 of 1]",
        "read src/d.js [planner had read 0 of 1]",
    ]
    # Without any plan file the step fact is simply absent; the planner fact still comes from the events.
    (run / "artifacts" / "plan.json").unlink()
    (run / "artifacts" / "plan-r0.json").unlink()
    assert experience.extract(run)["details"][0]["detail"].endswith(" [planner had read 2 of 3]")


def test_round_facts_are_never_clipped(tmp_path):
    events = [*call("implementer", "implement.start", "step:a", graded=False),
              asked(*({"kind": "read", "path": f"src/{i:02d}/" + "p" * 60} for i in range(8))),
              *call("implementer", "implement.context", "step:a")]
    run = write_run(tmp_path / "run", "ctx00006", events)
    write_plan(run, "a", "b")
    detail = experience.extract(run)["details"][0]["detail"]
    assert len(detail) == 300 and detail.startswith("read src/00/ppp") and detail.endswith("p [step 1 of 2; planner had read 0 of 8]")


def test_learner_prompt_describes_the_hand_off_and_keeps_it_when_trimmed():
    detail = {"situation": "implement.start", "signal": IMPL, "detail": "read src/a.js [step 1 of 4; planner had read 1 of 1]"}
    gap = {"kind": "create", "situation": "implement.start", "signal": IMPL, "runs": 10, "hits": 4, "rate": 0.4,
           "details": [detail] * 8}
    text = learn.learner_prompt(Library(), gap)
    data = json.loads(text)
    assert data["harness"] == learn.HARNESS and len(learn.HARNESS) <= 1500
    assert "context_files" in data["harness"] and "implement.context" in data["harness"]
    assert data["details"][0]["detail"].endswith("[step 1 of 4; planner had read 1 of 1]")
    trimmed = json.loads(learn.learner_prompt(Library(), gap, max_bytes=len(text.encode()) - 300))
    assert len(trimmed["details"]) < 8 and trimmed["harness"] == learn.HARNESS
    bare = learn.learner_prompt(Library(), {**gap, "details": []})
    floor = json.loads(learn.learner_prompt(Library(), gap, max_bytes=len(bare.encode())))
    assert floor["details"] == [] and floor["harness"] == learn.HARNESS

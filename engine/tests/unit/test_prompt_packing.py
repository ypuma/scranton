"""Whole data and evidence units survive pressure across the three model roles."""
import copy
import json

import pytest

from scranton_pipeline.agents.prompts import bounded
from scranton_pipeline.demo.fixture import config


def request(user):
    body = user.split('<<<FILE path="request">>>\n', 1)[1]
    return json.loads(body.split("\n<<<END>>>", 1)[0])


def with_room(tmp_path, role, room):
    cfg = config(tmp_path)
    cap = len(bounded(role, {}, [], cfg).system.encode()) + room
    return cfg.model_copy(update={"limits": cfg.limits.model_copy(update={"max_prompt_bytes": cap})})


def evidence(n, size, **attributes):
    return {"request": {"kind": "read", "path": f"file{n}.txt"}, "content": "x" * size,
            "evidence_id": f"E-{n:010x}", "ok": True, **attributes}


def test_replan_keeps_task_failures_and_read_over_verbose_previous_plan(tmp_path):
    cfg = with_room(tmp_path, "planner", 10000)
    record = {"id": "test", "status": "failed", "output_tail": "huge" * 8000 + "FAIL-28",
              "evidence_id": "K-0000000001"}
    data = {"replan_reason": "checks exhausted", "task": "remove bug", "context_rounds_left": 0,
            "replan_checks": [record], "previous_plan": {"summary": "x" * 100000},
            "feedback": {"kind": "output_invalid", "message": "FIX-SENTINEL"}}
    original = copy.deepcopy(data)
    read = evidence(1, 2000, python_read=True)
    prompt = bounded("planner", data, [read], cfg)
    assert len((prompt.system + prompt.user).encode()) <= cfg.limits.max_prompt_bytes
    packed = request(prompt.user)
    assert packed["replan_checks"][0]["output_tail"].endswith("FAIL-28")
    assert packed["feedback"] == data["feedback"] and packed["task"] == "remove bug"
    assert prompt.shown == [read["evidence_id"], record["evidence_id"]]
    assert "TRUNCATED" in prompt.user and "previous_plan" in prompt.user
    assert data == original


@pytest.mark.parametrize("role", ["planner", "implementer", "reviewer"])
def test_pressure_never_returns_half_a_json_block_or_false_citations(tmp_path, role):
    cfg = with_room(tmp_path, role, 5000)
    controls = {"task": "fix", "context_rounds_left": 0, "criteria": [{"id": "required"}],
                "feedback": {"kind": "checks_failed", "message": "the failure", "details": ["🙂" * 8000 + "TAIL"]},
                "step": {"title": "current step", "id": "work"}}
    prompt = bounded(role, controls, [evidence(1, 200)], cfg)
    packed = request(prompt.user)
    assert packed["task"] == "fix" and packed["criteria"] == controls["criteria"]
    assert packed["step"] == controls["step"] and packed["context_rounds_left"] == 0
    assert packed["feedback"]["message"] == "the failure" and "TAIL" in prompt.user
    assert "TRUNCATED" in prompt.user and len((prompt.system + prompt.user).encode()) <= cfg.limits.max_prompt_bytes
    assert all(json.dumps(item, ensure_ascii=True) in prompt.user for item in prompt.items)


def test_one_oversized_high_priority_item_does_not_evict_everything_smaller(tmp_path):
    cfg = with_room(tmp_path, "implementer", 2000)
    small = evidence(1, 400)
    large = evidence(2, 30000, python_read=True)
    prompt = bounded("implementer", {"task": "read"}, [small, large], cfg)
    assert prompt.items == [small] and prompt.unverifiable == ["file2.txt"]
    assert "TRUNCATED" in prompt.user and large["evidence_id"] not in prompt.user


def test_reviewer_does_not_lose_small_hunks_after_a_large_generated_file(tmp_path):
    cfg = with_room(tmp_path, "reviewer", 3000)
    giant = {'path': "bundle", 'evidence_id': "H-0000000001", 'content': "x" * 12000}
    useful = {'path': "src", 'evidence_id': "H-0000000002", 'content': "fix"}
    prompt = bounded("reviewer", {"task": "review", "hunks": [giant, useful]}, [], cfg)
    assert prompt.shown == [useful["evidence_id"]] and request(prompt.user)["hunks"] == [useful]
    assert giant["evidence_id"] not in prompt.user and "TRUNCATED" in prompt.user


def test_many_items_must_not_serialize_quadratically(tmp_path, monkeypatch):
    cfg = with_room(tmp_path, "implementer", 3500)
    entries = [evidence(n, 300) for n in range(120)]
    dumps = json.dumps
    count = 0

    def counted(*args, **kwargs):
        nonlocal count
        count += 1
        return dumps(*args, **kwargs)

    monkeypatch.setattr(json, "dumps", counted)
    result = bounded("implementer", {"task": "fix"}, entries, cfg)
    assert result.items and result.items[-1] == entries[-1]
    assert count < 10 * len(entries)


def test_desktop_keeps_stable_prefix_without_carrying_obsolete_evidence(tmp_path):
    cfg = with_room(tmp_path, "implementer", 40000)
    cfg = cfg.model_copy(update={"conversation": True})
    records = [evidence(1, 12000), evidence(2, 8000)]
    first = bounded("implementer", {"task": "fix", "context_rounds_left": 2}, records[:1], cfg)
    second = bounded("implementer", {"task": "fix", "context_rounds_left": 1}, records, cfg)
    assert '<<<FILE path="turn">>>' in first.user
    assert second.user.startswith(first.user.split('<<<FILE path="turn">>>')[0])
    assert '"context_rounds_left": 1' in second.user and '"context_rounds_left": 2' not in second.user
    changed = bounded("implementer", {"task": "fix", "context_rounds_left": 0},
                      [{**records[0], "evidence_id": "E-9999999999", "content": "fresh"}], cfg)
    assert "fresh" in changed.user and records[0]["evidence_id"] not in changed.user


def test_desktop_prioritizes_evidence_at_the_exact_byte_limit(tmp_path):
    cfg = config(tmp_path)
    data = {"task": "fix", "context_rounds_left": 1}
    records = [evidence(1, 6000)]
    before = bounded("planner", data, records, cfg)
    limit = len((before.system + before.user).encode())
    tight = cfg.model_copy(update={"conversation": True,
                                   "limits": cfg.limits.model_copy(update={"max_prompt_bytes": limit})})
    current = bounded("planner", data, records, tight)
    assert current.shown == before.shown and current.user == before.user


def test_oversize_mandatory_fields_prevent_a_wire_call(tmp_path):
    from scranton_pipeline.agents.gateway import ChatModelGateway
    from scranton_pipeline.errors import EngineError
    from scranton_pipeline.models import PlannerTurn
    from scranton_pipeline.observability import EventLog, UsageLedger
    from scranton_pipeline.tools.secrets import Redactor

    cfg = with_room(tmp_path, "planner", 5000)
    prompt = bounded("planner", {"task": "a" * 100000}, [], cfg)
    ledger = UsageLedger(tmp_path / "usage.jsonl")
    gw = ChatModelGateway({}, cfg, ledger, EventLog(tmp_path / "events.jsonl", "wiretest", Redactor()))
    with pytest.raises(EngineError) as err:
        prompt.complete(gw, "planner", PlannerTurn)
    assert err.value.code == "prompt_budget_exhausted" and not ledger.totals().calls

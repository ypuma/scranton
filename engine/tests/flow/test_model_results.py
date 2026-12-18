"""A completion is one proposal. Partial or ambiguous proposals cannot enter the graph."""
import json
from types import SimpleNamespace

import pytest
from langchain_core.messages import AIMessage

from scranton_pipeline.agents.gateway import ChatModelGateway
from scranton_pipeline.config import EngineConfig
from scranton_pipeline.errors import EngineError, FailureClass, TransientError
from scranton_pipeline.models import PlannerTurn
from scranton_pipeline.observability import EventLog, _rows
from scranton_pipeline.report import usage_summary
from scranton_pipeline.tools.secrets import Redactor

from .conftest import PLAN
from .test_agents import gateway
from .test_command_provider import clean, model

VALID = json.dumps(PLAN)


def complete(gw):
    return gw.complete("planner", system="rules", user="task", schema=PlannerTurn)


def stub(case, text, *, finish="stop", structured=False):
    raw = AIMessage(content=text, response_metadata={"finish_reason": finish},
                    usage_metadata={"input_tokens": 23, "output_tokens": 10, "total_tokens": 33})
    chat = SimpleNamespace(invoke=lambda messages: raw)
    if structured:
        chat.with_structured_output = lambda *a, **k: SimpleNamespace(
            invoke=lambda messages: {"raw": raw, "parsed": PLAN, "parsing_error": None})
    return gateway(case, chat, mode="json_schema" if structured else "json_text")


@pytest.mark.parametrize("text", [
    '{"outer":' + VALID,
    '{"outer":' + VALID + ',"partial":',
    "[" + VALID + "]",
    "[0, " + VALID + "]",
    "[false, " + VALID,
    "[null, " + VALID + "]",
    VALID + "\n" + VALID,
    VALID + "\n" + '{"partial":',
    VALID.replace('"kind": "plan"', '"kind": "answer", "kind": "plan"'),
])
def test_no_inner_second_or_ambiguous_decision(case, text):
    gw = stub(case, text)
    with pytest.raises(EngineError) as err:
        complete(gw)
    assert err.value.failure_class == FailureClass.LLM_OUTPUT
    assert gw.ledger.totals().calls == 1
    assert not _rows(gw.ledger.path)[0]["ok"]


@pytest.mark.parametrize("preamble", ["Example: {}", "Updated items[0].", "- [x] done"])
def test_single_valid_object_after_empty_example_and_json_fence(case, preamble):
    gw = stub(case, preamble + "\nActual:\n" + chr(96) * 3 + "json\n" + VALID + "\n" + chr(96) * 3)
    assert complete(gw).parsed.plan.summary == "Fix addition"


@pytest.mark.parametrize("structured", [False, True])
def test_length_wins_over_complete_looking_result_and_preserves_charge(case, structured):
    gw = stub(case, VALID, finish="length", structured=structured)
    with pytest.raises(EngineError) as err:
        complete(gw)
    assert err.value.code == "output_truncated"
    assert err.value.failure_class == FailureClass.LLM_OUTPUT
    assert "shorter" in (err.value.detail or err.value.message).lower()
    record, = _rows(gw.ledger.path)
    assert record["input_tokens"] == 23 and record["output_tokens"] == 10 and not record["ok"]
    call, = _rows(gw.events.path)
    assert call["data"]["reason"] == "output_truncated"
    assert "Fix addition" not in gw.events.path.read_text()


def test_private_command_stop_reason_is_forwarded_to_output_repair(tmp_path):
    chat, cfg, observed, ledger = model(tmp_path)
    provider = tmp_path / "provider.py"
    provider.write_text(provider.read_text().replace('"usage": usage', '"usage": usage, "finish_reason": "length"'))
    engine = EngineConfig(models={r: cfg for r in ("planner", "implementer", "reviewer")}, allow_no_checks=True)
    events = EventLog(tmp_path / "events.jsonl", "command03", Redactor())
    with pytest.raises(EngineError) as err:
        complete(ChatModelGateway({"planner": chat}, engine, ledger, events))
    assert err.value.code == "output_truncated" and "shorter" in (err.value.detail or err.value.message).lower()
    assert ledger.totals().output_tokens == 17
    clean(tmp_path, observed)


def test_validation_repair_reports_locator_without_echoing_raw_payload(case):
    gw = stub(case, '{"kind":"plan", "plan":{"steps":"RAW_PRIVATE_RESULT"}}')
    with pytest.raises(EngineError) as err:
        complete(gw)
    assert err.value.code == "output_invalid"
    assert "steps" in err.value.detail and "RAW_PRIVATE_RESULT" not in err.value.detail


@pytest.mark.parametrize("code", [401, 403, 429, 408, 503])
def test_pre_generation_refusal_releases_only_tokens_and_uncertain_transport_retains_estimate(case, code):
    def invoke(messages):
        exc = RuntimeError("private upstream error")
        exc.status_code = code
        raise exc

    gw = gateway(case, SimpleNamespace(invoke=invoke))
    with pytest.raises(EngineError if code in (401, 403) else TransientError):
        complete(gw)
    usage = usage_summary(SimpleNamespace(ledger=gw.ledger, run_dir=case["tmp"], cfg=gw.cfg))
    assert usage["calls"] == 1 and usage["estimated_calls"] == 1
    assert usage["budget_tokens"] == usage["input_tokens"] + usage["output_tokens"]
    assert (usage["budget_tokens"] == 0) == (code in (401, 403, 429))
    assert "private upstream" not in gw.events.path.read_text()
    assert "private upstream" not in gw.ledger.path.read_text()


@pytest.mark.parametrize("code,hint", [(75, "rate_limited"), (1, "model_unavailable"), (1, "sign_in")])
def test_command_rejection_preserves_retry_semantics_and_never_charges_a_full_completion(tmp_path, code, hint):
    chat, cfg, observed, ledger = model(tmp_path)
    provider = tmp_path / "provider.py"
    provider.write_text(provider.read_text().split("if mode ==")[0] +
                        'assert os.environ["SCRANTON_PIPELINE_RESULT_HINTS"] == "1"\n' +
                        f'response.write_text(json.dumps({{"rejection": "{hint}"}}))\n' +
                        f'sys.exit({code})\n')
    engine = EngineConfig(models={r: cfg for r in ("planner", "implementer", "reviewer")}, allow_no_checks=True)
    events = EventLog(tmp_path / "events.jsonl", "command04", Redactor())
    with pytest.raises(TransientError if code == 75 else EngineError):
        complete(ChatModelGateway({"planner": chat}, engine, ledger, events))
    row, = _rows(ledger.path)
    assert row["reason"] == hint and row["estimated"]
    assert not row["ok"] and not row["reserved"]
    assert row["input_tokens"] == 0 and row["output_tokens"] == 0
    clean(tmp_path, observed)


def test_native_call_without_provider_usage_uses_response_size(case):
    raw = AIMessage(content=VALID)
    chat = SimpleNamespace(with_structured_output=lambda *a, **k: SimpleNamespace(
        invoke=lambda messages: {"raw": raw, "parsed": PLAN, "parsing_error": None}))
    gw = gateway(case, chat, mode="json_schema")
    assert complete(gw).usage.output_tokens == len(VALID.encode()) // 4
    assert _rows(gw.ledger.path)[0]["estimated"]


def test_usage_breakdown_matches_ledger_and_event_excluding_cached_input(case):
    raw = AIMessage(content=VALID, usage_metadata={"input_tokens": 400, "output_tokens": 23, "total_tokens": 423,
                                                  "input_token_details": {"cache_read": 385}})
    gw = gateway(case, SimpleNamespace(invoke=lambda messages: raw))
    assert complete(gw).parsed.plan
    value = usage_summary(SimpleNamespace(ledger=gw.ledger, run_dir=case["tmp"], cfg=gw.cfg))
    assert value["budget_tokens"] == 38 == _rows(gw.events.path)[0]["data"]["budget_tokens"]
    assert value["cached_input_tokens"] == 385 and value["estimated_calls"] == 0
    assert value["max_llm_calls"] == gw.cfg.limits.max_llm_calls


@pytest.mark.parametrize("kind", ["skills", "guidance"])
@pytest.mark.parametrize("extra", ["", "suffix", "field", "not_object", "evidence", "unclosed"])
def test_only_complete_legacy_advice_can_be_dropped(case, kind, extra):
    from scranton_pipeline.agents.gateway import json_system
    from scranton_pipeline.agents.packing import block

    received = []

    def invoke(messages):
        received.append(messages[1].content)
        return AIMessage(content=VALID)

    gw = gateway(case, SimpleNamespace(invoke=invoke))
    system = json_system("rules", PlannerTurn)
    body = block("request", {"task": "make change", "important": "x" * 8000}) + "\n"
    cap = len((body + system).encode())
    gw.cfg = gw.cfg.model_copy(update={"limits": gw.cfg.limits.model_copy(update={"max_prompt_bytes": cap})})
    value = {kind: "optional advice"}
    if extra == "field":
        value["evidence_id"] = "E-1234567890"
    full = body + "\n" + block("evidence" if extra == "evidence" else kind,
                                 ["x"] if extra == "not_object" else value)
    if extra == "suffix":
        full += "\ntrailing data"
    if extra == "unclosed":
        full = full[:-1]
    if extra:
        with pytest.raises(EngineError) as err:
            gw.complete("planner", system=system, user=full, schema=PlannerTurn)
        assert err.value.code == "prompt_budget_exhausted" and not gw.ledger.totals().calls
        assert not received
    else:
        gw.complete("planner", system=system, user=full, schema=PlannerTurn)
        assert received == [body]

def test_budget_summary_identifies_unsettled_tokens_without_refunding_an_interrupted_model_call(case):
    gw = gateway(case, SimpleNamespace())
    deps = SimpleNamespace(ledger=gw.ledger, run_dir=case["tmp"], cfg=gw.cfg)
    slot, _, _ = gw.ledger.reserve(role="planner", model="fixture", scope="", input_tokens=100, output_tokens=20,
                                   max_calls=20, max_tokens=5000)
    before = usage_summary(deps)
    assert before["reserved_calls"] == 1 and before["reserved_tokens"] == before["budget_tokens"] == 120
    assert before["estimated_cost"] is None
    gw.ledger.finish(slot, input_tokens=40, output_tokens=9, cached_input_tokens=20, duration_s=0.1, ok=True)
    after = usage_summary(deps)
    assert after["budget_tokens"] == 29
    assert "reserved_tokens" not in after and "reserved_calls" not in after

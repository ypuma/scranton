"""Provider wait hints must never create a second billable call on their own."""
import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from types import SimpleNamespace

import pytest
from langchain_core.messages import AIMessage

from scranton_pipeline import graph, provider_limits
from scranton_pipeline.agents.gateway import ChatModelGateway, admission_guard
from scranton_pipeline.config import EngineConfig
from scranton_pipeline.demo.fixture import PLAN, config
from scranton_pipeline.errors import ProviderRefused, RateLimited, SuspendRequested, TransientError
from scranton_pipeline.observability import EventLog, UsageLedger, _rows
from scranton_pipeline.tools.secrets import Redactor

from .conftest import begin, cli, decision
from .test_agents import gateway
from .test_command_provider import clean, model
from .test_model_results import VALID, complete


def rejected(status=429, *, reason=None, headers=None):
    exc = RuntimeError("PRIVATE upstream error")
    exc.status_code = status
    exc.body = {"error": {"message": "PRIVATE", **(reason or {})}}
    exc.response = SimpleNamespace(headers=headers or {})
    return exc


def once(case, failure):
    calls = []

    def invoke(messages):
        calls.append(time.monotonic())
        if len(calls) == 1:
            raise failure
        return AIMessage(content=VALID, usage_metadata={"input_tokens": 44, "output_tokens": 10, "total_tokens": 54})
    return gateway(case, SimpleNamespace(invoke=invoke)), calls


@pytest.mark.parametrize("reason", [
    {"code": "project_spend_limit_exceeded"},
    {"code": "insufficient_quota"},
    {"code": 429, "type": "insufficient_quota"},
    {"code": "organization_usage_limit_exceeded"},
    {"details": {"error_code": "enforced_spend_limit_reached"}},
])
def test_direct_hard_limits_do_not_retry_or_charge(case, reason):
    gw, calls = once(case, rejected(reason=reason, headers={"Retry-After": "100"}))
    with pytest.raises(ProviderRefused) as failure:
        complete(gw)
    assert failure.value.reason == "limit_reached" and len(calls) == 1
    row, = gw.ledger.snapshot()
    assert row["reason"] == "limit_reached" and gw.ledger.charge(row) == 0
    assert "retry_after_ms" not in row
    assert "PRIVATE" not in str(failure.value) + gw.events.path.read_text() + gw.ledger.path.read_text()


@pytest.mark.parametrize("code", [429, 503])
def test_direct_cooldown_survives_reopen_before_admitting_a_second_call(case, code):
    headers = {"Retry-After": "Tue, 15 Dec 2026 12:00:01 GMT", "Date": "Tue, 15 Dec 2026 12:00:00 GMT"}
    gw, calls = once(case, rejected(status=code, headers=headers))
    with pytest.raises(TransientError):
        complete(gw)
    row, = gw.ledger.snapshot()
    assert row["retry_after_ms"] == 1000
    assert (gw.ledger.charge(row) == 0) == (code == 429)
    event = _rows(gw.events.path)[-1]["data"]
    assert event["retry_after_ms"] == 1000 and "retry_key" not in event
    gw = ChatModelGateway(gw.models, gw.cfg, UsageLedger(gw.ledger.path), gw.events)
    assert complete(gw).parsed.plan
    assert len(calls) == 2 and 0.98 <= calls[1] - calls[0] < 3
    assert len(gw.ledger.snapshot()) == 2
    assert "PRIVATE" not in gw.events.path.read_text() + gw.ledger.path.read_text()


@pytest.mark.parametrize("code,hint,charged", [
    (75, {"rejection": "rate_limited", "retry_after_ms": 45000}, False),
    (75, {"retry_after_ms": 950}, True),
    (1, {"rejection": "limit_reached"}, False),
    (75, {"rejection": "rate_limited", "retry_after_ms": True}, True),
    (75, {"rejection": "rate_limited", "retry_after_ms": 10, "secret": "PRIVATE"}, True),
])
def test_command_retry_protocol_is_explicit_and_never_credits_an_ambiguous_request(tmp_path, code, hint, charged):
    chat, cfg, observed, ledger = model(tmp_path)
    provider = tmp_path / "provider.py"
    provider.write_text(provider.read_text().split("if mode ==")[0] +
                        'assert os.environ["SCRANTON_PIPELINE_RETRY_HINTS"] == "1"\n' +
                        f'response.write_text(json.dumps({hint!r}))\n' +
                        f'sys.exit({code})\n')
    engine = EngineConfig(models={r: cfg for r in ("planner", "implementer", "reviewer")}, allow_no_checks=True)
    events = EventLog(tmp_path / "events.jsonl", "command04", Redactor())
    with pytest.raises(TransientError if code == 75 else ProviderRefused):
        complete(ChatModelGateway({"planner": chat}, engine, ledger, events))
    row, = ledger.snapshot()
    assert (ledger.charge(row) > 0) == charged
    if not charged or not hint.get("rejection"):
        assert row.get("retry_after_ms") == hint.get("retry_after_ms")
        assert row["reason"] == hint.get("rejection", "transport")
    else:
        assert "retry_after_ms" not in row
    assert "PRIVATE" not in events.path.read_text() + ledger.path.read_text()
    clean(tmp_path, observed)


def test_wait_can_be_suspended_without_reserving_and_does_not_block_another_model(case):
    gw, calls = once(case, rejected(headers={"retry-after": "5"}))
    with pytest.raises(RateLimited):
        complete(gw)
    waiting, stop = Event(), Event()

    def guard():
        waiting.set()
        if stop.is_set():
            raise SuspendRequested()
        return 10

    def second_lane():
        token = admission_guard.set(guard)
        try:
            complete(gw)
        finally:
            admission_guard.reset(token)

    planner = gw.cfg.models.planner.model_copy(update={"model": "not-limited"})
    other_cfg = gw.cfg.model_copy(update={"models": gw.cfg.models.model_copy(update={"planner": planner})})
    other = ChatModelGateway(gw.models, other_cfg, gw.ledger, gw.events)
    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(second_lane)
        try:
            assert waiting.wait(1.0)
            assert len(gw.ledger.snapshot()) == len(calls) == 1
            before = time.monotonic()
            assert complete(other).parsed.plan
            assert time.monotonic() - before < 1 and len(calls) == 2
        finally:
            stop.set()
        with pytest.raises(SuspendRequested):
            future.result(timeout=1)
    assert len(gw.ledger.snapshot()) == len(calls) == 2


def test_a_long_wait_suspends_without_reserving_or_sleeping_past_the_active_deadline(case):
    gw, calls = once(case, rejected(headers={"retry-after": "5"}))
    with pytest.raises(RateLimited):
        complete(gw)
    t = admission_guard.set(lambda: 0.1)
    try:
        with pytest.raises(SuspendRequested, match="(?i)provider"):
            complete(gw)
    finally:
        admission_guard.reset(t)
    assert len(calls) == len(gw.ledger.snapshot()) == 1


@pytest.mark.parametrize("resume", [False, True])
def test_command_retry_through_real_graph_and_checkpoints(case, resume):
    script = case["tmp"] / "limited.py"
    marker = case["tmp"] / "calls"
    plan = case["tmp"] / "plan.json"
    plan.write_text(json.dumps(PLAN))
    script.write_text('''import json, sys, time
from pathlib import Path
marker, plan, request, response = map(Path, sys.argv[1:])
assert json.loads(request.read_text())["role"] == "planner"
first = not marker.exists()
with marker.open("a") as out:
    print(time.time(), file=out)
if first:
    response.write_text(json.dumps({"rejection": "rate_limited", "retry_after_ms": 2200}))
    sys.exit(75)
response.write_text(json.dumps({"text": plan.read_text(), "usage": None}))
''')
    case["cfg"]["models"]["planner"] = {"provider": "command", "model": "limited", "command":
        [sys.executable, str(script), str(marker), str(plan)]}
    if resume:
        case["cfg"]["limits"]["max_transient_attempts"] = 1
    run = case["root"] / "test0001"
    code, status = begin(case, delivery="apply")
    if resume:
        assert code == 5 and status["status"] == "suspended" and status["usage"]["calls"] == 1, status
        assert len(marker.read_text().splitlines()) == 1
        code, status = cli("resume", "--run-dir", run, "--trust-host")
    assert code == 3 and status["usage"]["calls"] == 2, status
    first, second = map(float, marker.read_text().splitlines())
    assert second - first >= 2.19
    refused, success = _rows(run / "usage.jsonl")
    assert refused["retry_after_ms"] == 2200 and UsageLedger.charge(refused) == 0 and success["ok"]
    if not resume:
        finished, = (r["data"] for r in _rows(run / "events.jsonl") if r["type"] == "node_finished" and r["node"] == "plan")
        assert finished["duration_s"] >= 2.19
    code, status = decision(case, status)
    assert code == 3 and status["pending"]["gate"] == "delivery", status
    code, status = decision(case, status)
    assert code == 0 and status["status"] == "succeeded", status


@pytest.fixture
def timed_node(monkeypatch, tmp_path):
    clock = SimpleNamespace(now=100.0)
    monkeypatch.setattr(graph, "time", SimpleNamespace(monotonic=lambda: clock.now))
    monkeypatch.setattr(graph, "make_status", lambda state, deps, **kw: state)
    monkeypatch.setattr(graph, "write_status", lambda *_: None)
    deps = SimpleNamespace(run_dir=tmp_path, cfg=config(tmp_path, sandbox="host"),
        events=SimpleNamespace(emit=lambda *a, **kw: None),
        stop=SimpleNamespace(cancel_requested=lambda: False, suspend_requested=lambda: False))
    return clock, deps


@pytest.mark.parametrize("late", [False, True])
def test_serial_transient_and_backoff_count_once_and_respect_deadline(timed_node, late):
    clock, deps = timed_node
    calls = []

    def node(state, d):
        calls.append(clock.now)
        if len(calls) == 1:
            clock.now += 3
            raise TransientError("retry")
        clock.now += 1
        return {}

    run = graph.instrument("plan", node, deps)
    state = {"active_seconds": deps.cfg.limits.max_active_seconds - 7}
    with pytest.raises(TransientError):
        run(state)
    clock.now += 5 if late else 2
    result = run(state)
    if late:
        assert result["failure"]["code"] == "run_time_exhausted" and len(calls) == 1
    else:
        assert result["active_seconds"] == result["history"][0]["duration_s"] == 6
        clock.now += 100
        assert run({})["active_seconds"] == 1


def test_cancelled_final_command_attempt_does_not_suspend(timed_node):
    _, deps = timed_node

    def node(state, d):
        d.stop.cancel_requested = lambda: True
        raise TransientError("stopped")

    assert graph.instrument("implement", node, deps)({})["outcome"] == "cancelled"


def test_overlapping_model_delays_never_shorten_and_survive_clock_change(monkeypatch):
    waits = provider_limits.ProviderWaits()
    clock = SimpleNamespace(wall=1000, mono=100)
    monkeypatch.setattr(provider_limits, "time", SimpleNamespace(time=lambda: clock.wall, monotonic=lambda: clock.mono))
    rows = [waits.record("one", 5000), waits.record("two", 2000), waits.record("one", 3000)]
    assert waits.remaining(rows, "one") == 5 and waits.remaining(rows, "two") == 2
    clock.wall += 100
    clock.mono += 2
    assert waits.remaining(rows, "one") == 3 and waits.remaining(rows, "two") == 0
    clock.wall -= 110
    assert provider_limits.ProviderWaits().remaining(rows, "one") == 5
    clock.mono += 4
    assert waits.remaining(rows, "one") == 0


def test_cancel_during_long_exponential_backoff_prevents_retry(timed_node, monkeypatch):
    clock, deps = timed_node

    def stop_after(seconds):
        assert 0 < seconds <= 0.1
        clock.now += seconds
        deps.stop.cancel_requested = lambda: True

    monkeypatch.setattr(graph.time, "sleep", stop_after, raising=False)
    run = graph.instrument("review", lambda *_: pytest.fail("post-cancel dispatch"), deps)
    runtime = SimpleNamespace(execution_info=SimpleNamespace(node_attempt=8))
    assert run({}, runtime=runtime)["outcome"] == "cancelled"


@pytest.mark.parametrize("value", ["5.7", "-2", "1e9", "dec 16 2026 10:11:12 -0200", "Fri, 15 Dec 2028 12:00:00 +0100"])
def test_only_http_dates_or_decimal_seconds_are_wait_hints(value):
    assert provider_limits.retry_after_ms(rejected(headers={"Retry-After": value})) == 0

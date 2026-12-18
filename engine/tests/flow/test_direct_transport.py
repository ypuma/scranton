"""Exercise the pinned OpenAI adapter, including its response parser."""
import json
import select
import socket
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import pytest
from langchain_openai import ChatOpenAI
from pydantic import SecretStr

from scranton_pipeline import errors
from scranton_pipeline.agents.gateway import ChatModelGateway, admission_guard
from scranton_pipeline.agents.providers import openai_compatible
from scranton_pipeline.config import EngineConfig
from scranton_pipeline.errors import EngineError, FailureClass, RateLimited
from scranton_pipeline.observability import EventLog, UsageLedger
from scranton_pipeline.tools.process import StopSignal
from scranton_pipeline.tools.secrets import Redactor

from .test_agents import gateway
from .test_command_provider import clean, model
from .test_model_results import VALID, complete


def reply(text=VALID, finish="stop"):
    return {"id": "local", "model": "mock", "object": "chat.completion", "created": 0,
            "choices": [{"index": 0, "finish_reason": finish, "message": {"role": "assistant", "content": text}}],
            "usage": {"prompt_tokens": 23, "completion_tokens": 11, "total_tokens": 34,
                      "prompt_tokens_details": {"cached_tokens": 7}}}


def mock(client):
    return ChatOpenAI(model="mock", base_url="https://offline.invalid/v1", api_key=SecretStr("fake"), http_socket_options=(),
                      max_retries=0, http_client=client)


@pytest.mark.parametrize("mode", ["json_text", "json_schema", "function_calling"])
def test_sdk_reports_output_limit_before_parsing_and_retains_usage(case, mode):
    with httpx.Client(transport=httpx.MockTransport(lambda _: httpx.Response(200, json=reply("{", "length")))) as client:
        gw = gateway(case, mock(client), mode=mode)
        with pytest.raises(EngineError) as err:
            complete(gw)
        assert err.value.code == "output_truncated"
        row, = gw.ledger.snapshot()
        assert (row["input_tokens"], row["output_tokens"], row.get("cached_input_tokens")) == (23, 11, 7)
        assert not row["estimated"] and not row["ok"]


@pytest.mark.parametrize("mode", ["json_text", "json_schema", "function_calling"])
@pytest.mark.parametrize("code", ["rate_limit_exceeded", "insufficient_quota", "unclassified"])
def test_sdk_error_envelope_is_not_sent_to_the_model_for_repair(case, mode, code):
    payload = {"error": {"code": code, "message": "PRIVATE provider failure"}}
    with httpx.Client(transport=httpx.MockTransport(lambda _: httpx.Response(200, json=payload))) as client:
        gw = gateway(case, mock(client), mode=mode)
        with pytest.raises((EngineError, RateLimited)) as err:
            complete(gw)
        record, = gw.ledger.snapshot()
        if code == "rate_limit_exceeded":
            assert isinstance(err.value, RateLimited)
        else:
            assert isinstance(err.value, EngineError) and err.value.failure_class == FailureClass.INFRASTRUCTURE
        assert record["reason"] == {"rate_limit_exceeded": "rate_limited", "insufficient_quota": "limit_reached",
                                    "unclassified": "provider_rejected"}[code]
        assert (gw.ledger.charge(record) == 0) == (code != "unclassified")
        assert "PRIVATE" not in str(err.value) + gw.ledger.path.read_text() + gw.events.path.read_text()


def test_command_call_respects_remaining_active_time_and_cleans_up(tmp_path):
    chat, cfg, observed, ledger = model(tmp_path, "timeout")
    engine = EngineConfig(models={r: cfg for r in ("planner", "implementer", "reviewer")}, allow_no_checks=True)
    events = EventLog(tmp_path / "events.jsonl", "command05", Redactor())
    start = time.monotonic()

    def guard():
        remaining = start + 0.19 - time.monotonic()
        if remaining <= 0:
            raise EngineError(FailureClass.LIMIT, "run_time_exhausted", "Active run time exhausted")
        return remaining

    token = admission_guard.set(guard)
    try:
        with pytest.raises(EngineError) as error:
            complete(ChatModelGateway({"planner": chat}, engine, ledger, events))
        assert error.value.code == "run_time_exhausted"
        assert time.monotonic() - start < 0.8
        assert ledger.totals().calls == 1
        assert ledger.snapshot()[0]["reason"] == "run_time_exhausted"
        clean(tmp_path, observed)
    finally:
        admission_guard.reset(token)


@pytest.fixture
def endpoint(monkeypatch):
    for key in ("OPENAI_API_KEY", "OPENAI_PROXY", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
        monkeypatch.delenv(key, raising=False)
        monkeypatch.delenv(key.lower(), raising=False)
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    started, ended = threading.Event(), threading.Event()
    calls = []

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        disable_nagle_algorithm = True

        def log_message(self, *_):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            text = body["messages"][-1]["content"]
            if text == "disconnect":
                self.close_connection = True
                return
            response = reply()
            if "tools" in body:
                name = body["tools"][0]["function"]["name"]
                response["choices"][0]["message"] = {"role": "assistant", "content": None, "tool_calls": [
                    {"id": "id1", "type": "function", "function": {"name": name, "arguments": VALID}}]}
            data = json.dumps(response).encode()
            calls.append((text, self.client_address))
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            if text == "ok":
                self.wfile.write(data)
                return
            started.set()
            try:
                for i in range(60):
                    if select.select([self.connection], [], [], 0.025)[0]:
                        self.close_connection = True
                        return
                    if text == "trickle":
                        self.wfile.write(data[i:i + 1])
                self.wfile.write(data[60:] if text == "trickle" else data)
            except OSError:
                self.close_connection = True
            finally:
                ended.set()

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=lambda: server.serve_forever(0.01), daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/v1", started, ended, calls
        finally:
            server.shutdown()
            thread.join(2)


@pytest.fixture
def direct(endpoint, tmp_path):
    def make(mode="json_text", timeout=3, url=None):
        model = {"provider": "openai_compatible", "model": "mock", "base_url": url or endpoint[0],
                 "api_key_env": "SCRANTON_TEST_KEY", "structured_output": mode, "timeout_s": timeout}
        cfg = EngineConfig(models={r: model for r in ("planner", "implementer", "reviewer")}, allow_no_checks=True)
        adapter = openai_compatible(cfg.models.planner, {"SCRANTON_TEST_KEY": "fixture"})
        ledger = UsageLedger(tmp_path / "usage.jsonl")
        events = EventLog(tmp_path / "events.jsonl", "direct01", Redactor())
        return ChatModelGateway({"planner": adapter}, cfg, ledger, events)

    return make


def invoke(gw, text):
    from scranton_pipeline.models import PlannerTurn
    return gw.complete("planner", system="rules", user=text, schema=PlannerTurn)


@pytest.mark.parametrize("mode", ["json_text", "json_schema", "function_calling"])
def test_direct_pool_reuses_connection_and_releases_loop(direct, endpoint, mode):
    gw = direct(mode)
    try:
        assert invoke(gw, "ok").parsed.plan and invoke(gw, "ok").parsed.plan
        assert len({addr for _, addr in endpoint[3]}) == 1
        assert gw.ledger.totals().calls == 2
    finally:
        gw.close()
        gw.close()
    assert not any(t.name == "pipeline-provider" for t in threading.enumerate())


def test_trickling_socket_is_closed_before_replacement(direct, endpoint):
    gw = direct(timeout=0.28)
    try:
        assert invoke(gw, "ok").parsed.plan
        with pytest.raises(errors.TransientError):
            invoke(gw, "trickle")
        assert endpoint[1].is_set() and endpoint[2].wait(0.4)
        assert invoke(gw, "ok").parsed.plan
        assert gw.ledger.totals().calls == 3 and gw.ledger.snapshot()[1]["estimated"]
    finally:
        gw.close()


@pytest.mark.parametrize("action", ["cancel", "suspend", "deadline"])
def test_silent_active_request_stops_promptly_without_interrupting_a_sibling(direct, endpoint, action):
    gw = direct()
    proceed = threading.Event()
    _, started, ended, calls = endpoint

    def guard():
        if proceed.is_set():
            if action == "cancel":
                raise errors.RunCancelled()
            if action == "suspend":
                raise errors.SuspendRequested()
            raise EngineError(FailureClass.LIMIT, "run_time_exhausted", "Active run time exhausted")
        return 2

    def stalled():
        token = admission_guard.set(guard)
        try:
            invoke(gw, "quiet")
        finally:
            admission_guard.reset(token)

    try:
        with ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(stalled)
            assert started.wait(1)
            assert invoke(gw, "ok").parsed.plan and not future.done()
            proceed.set()
            expected = {"cancel": errors.RunCancelled, "suspend": errors.SuspendRequested, "deadline": EngineError}[action]
            with pytest.raises(expected) as caught:
                future.result(timeout=0.6)
            if action == "deadline":
                assert caught.value.code == "run_time_exhausted"
            assert ended.wait(0.4)
        assert invoke(gw, "ok").parsed.plan
        assert [text for text, _ in calls] == ["quiet", "ok", "ok"]
        assert calls[1][1] == calls[2][1]
    finally:
        gw.close()


@pytest.mark.parametrize("mode", ["json_text", "json_schema", "function_calling"])
@pytest.mark.parametrize("code", [502, "503", 429])
def test_numeric_errors_within_http_success(case, mode, code):
    payload = {"error": {"code": code, "message": "PRIVATE"}}
    with httpx.Client(transport=httpx.MockTransport(lambda _: httpx.Response(200, json=payload))) as client:
        gw = gateway(case, mock(client), mode=mode)
        with pytest.raises(errors.TransientError):
            complete(gw)
        row, = gw.ledger.snapshot()
        assert row["reason"] == ("rate_limited" if code == 429 else "transport")
        assert (gw.ledger.charge(row) == 0) == (code == 429)


def test_refused_connection_was_never_sent_but_disconnect_after_body_stays_charged(direct):
    # On macOS a bound socket without listen() can silently drop SYNs until closed.
    with socket.socket() as unused:
        unused.bind(("127.0.0.1", 0))
        url = f"http://127.0.0.1:{unused.getsockname()[1]}/v1"
    gw = direct(url=url)
    try:
        with pytest.raises(errors.TransientError):
            invoke(gw, "ok")
    finally:
        gw.close()
    refused, = gw.ledger.snapshot()
    gw = direct()
    try:
        with pytest.raises(errors.TransientError):
            invoke(gw, "disconnect")
    finally:
        gw.close()
    _, lost = gw.ledger.snapshot()
    assert gw.ledger.charge(refused) == 0 and gw.ledger.charge(lost) > 0
    assert gw.ledger.totals().calls == 2


@pytest.mark.parametrize("arguments", [None, "malformed", "valid"])
def test_function_result_estimate_covers_arguments_and_preserves_charge_for_empty(case, arguments):
    large = "x" * 20_000

    def respond(request):
        body = json.loads(request.content)
        payload = reply("note" if arguments == "valid" else "")
        del payload["usage"]
        if arguments is not None:
            value = json.loads(VALID)
            value["plan"]["summary"] = large
            name = body["tools"][0]["function"]["name"]
            payload["choices"][0]["message"]["tool_calls"] = [
                {"id": "test", "type": "function", "function": {"name": name, "arguments":
                    json.dumps(value) if arguments == "valid" else "not JSON " + large}}]
        return httpx.Response(200, json=payload)

    with httpx.Client(transport=httpx.MockTransport(respond)) as client:
        gw = gateway(case, mock(client), mode="function_calling")
        try:
            complete(gw)
        except EngineError as exc:
            assert exc.failure_class == FailureClass.LLM_OUTPUT
    row, = gw.ledger.snapshot()
    assert row["estimated"]
    if arguments is None:
        assert row["output_tokens"] == gw.cfg.models.planner.max_output_tokens
    else:
        assert 5000 <= row["output_tokens"] < 6500


def test_command_stop_record_classifies_user_cancellation(tmp_path):
    stop = StopSignal(tmp_path / "cancel")
    chat, cfg, observed, ledger = model(tmp_path, "timeout", stop=stop)
    engine = EngineConfig(models={r: cfg for r in ("planner", "implementer", "reviewer")}, allow_no_checks=True)
    events = EventLog(tmp_path / "events.jsonl", "command06", Redactor())

    def guard():
        if stop.cancel_requested():
            raise errors.RunCancelled()
        return 2

    token = admission_guard.set(guard)
    timer = threading.Timer(0.25, stop.cancel_file.touch)
    timer.start()
    try:
        with pytest.raises(errors.RunCancelled):
            complete(ChatModelGateway({"planner": chat}, engine, ledger, events))
        assert ledger.snapshot()[0]["reason"] == "cancelled"
        clean(tmp_path, observed)
    finally:
        timer.cancel()
        admission_guard.reset(token)


@pytest.mark.parametrize("kind,charged", [(httpx.ConnectError, False), (httpx.ConnectTimeout, False),
                                            (httpx.ReadTimeout, True), (httpx.ReadError, True)])
def test_only_transport_proof_of_failure_before_sending_can_release_reservation(case, kind, charged):
    def fail(request):
        raise kind("PRIVATE", request=request)

    with httpx.Client(transport=httpx.MockTransport(fail)) as client:
        gw = gateway(case, mock(client))
        with pytest.raises(errors.TransientError):
            complete(gw)
        row, = gw.ledger.snapshot()
        assert (gw.ledger.charge(row) > 0) == charged

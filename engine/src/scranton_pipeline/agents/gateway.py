"""One bounded call, no hidden retries; LangGraph owns transient retry policy."""
import json
import queue
import threading
import time
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any, Generic, Protocol, TypeVar

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage
from pydantic import BaseModel, ValidationError

from scranton_pipeline.agents.output import proposal, require_complete, text_content
from scranton_pipeline.agents.packing import without_advice
from scranton_pipeline.agents.providers import Role
from scranton_pipeline.agents.response_error import response_error
from scranton_pipeline.agents.settlement import Charge, Counts, reason_for, settle
from scranton_pipeline.agents.transport import Guard, ManagedProvider, ProviderPool
from scranton_pipeline.config import EngineConfig
from scranton_pipeline.errors import (
    EngineError,
    FailureClass,
    RunCancelled,
    SuspendRequested,
    TransientError,
)
from scranton_pipeline.models import Usage
from scranton_pipeline.observability import EventLog, UsageLedger
from scranton_pipeline.provider_limits import provider_key

T = TypeVar("T", bound=BaseModel)
admission_guard: ContextVar[Guard | None] = ContextVar("pipeline_admission", default=None)
call_context: ContextVar[tuple[str, str | None]] = ContextVar("pipeline_call", default=("", None))


@contextmanager
def model_scope(scope: str, lane: str | None, check: Guard) -> Iterator[None]:
    context = call_context.set((scope, lane))
    guard = admission_guard.set(check)
    try:
        yield
    finally:
        admission_guard.reset(guard)
        call_context.reset(context)


def refiner_guard(deadline: float, stopped: Callable[[], bool]) -> Guard:
    def remaining() -> float:
        if stopped():
            raise SuspendRequested("Refiner stopped")
        left = deadline - time.monotonic()
        if left <= 0:
            raise TimeoutError("Refiner time budget exhausted")
        return left
    return remaining


@dataclass(frozen=True)
class Completion(Generic[T]):  # noqa: UP046
    parsed: T
    usage: Usage
    model: str
    duration_s: float


class ModelGateway(Protocol):
    def complete(self, role: Role, *, system: str, user: str, schema: type[T], guidance_bytes: int = 0, instructions_bytes: int = 0, skills_bytes: int = 0, incomplete: bool = False) -> Completion[T]: ...


def json_system(system: str, schema: type[BaseModel], *, compact: bool = False) -> str:
    prefix = "\nReturn one JSON object matching:\n"
    value = schema.model_json_schema()
    suffix = prefix + json.dumps(value)
    if not compact and system.endswith(suffix):
        return system
    if compact or prefix in system:
        minimal = prefix + json.dumps(value, separators=(",", ":"))
        if system.endswith(minimal):
            return system
        if compact:
            return system.removesuffix(suffix) + minimal
    return system + suffix


def deadline_call(fn: Any, seconds: float) -> Any:
    result: queue.Queue[tuple[bool, Any]] = queue.Queue(maxsize=1)

    def worker() -> None:
        try:
            result.put((True, fn()))
        except Exception as exc:  # noqa: BLE001 - transfer worker failures to caller
            result.put((False, exc))

    threading.Thread(target=worker, daemon=True).start()
    try:
        ok, value = result.get(timeout=seconds)
    except queue.Empty:
        raise TransientError("Model total deadline exceeded") from None
    if not ok:
        raise value
    return value


class ChatModelGateway:
    def __init__(self, models: Mapping[Role, BaseChatModel], cfg: EngineConfig,
                 ledger: UsageLedger, events: EventLog) -> None:
        self.models, self.cfg, self.ledger, self.events = models, cfg, ledger, events
        owned = [model for model in models.values() if isinstance(model, ManagedProvider)]
        self.pool = ProviderPool(owned) if owned else None

    def close(self) -> None:
        if self.pool:
            self.pool.close()

    def complete(self, role: Role, *, system: str, user: str, schema: type[T], guidance_bytes: int = 0, instructions_bytes: int = 0, skills_bytes: int = 0, incomplete: bool = False) -> Completion[T]:
        if incomplete:
            raise EngineError(FailureClass.LIMIT, "prompt_budget_exhausted",
                              "Task and required fields exceed the prompt budget. Narrow the task or plan step.")
        cfg = getattr(self.cfg.models, role)
        if role not in self.models:
            raise EngineError(FailureClass.INFRASTRUCTURE, "missing_model", "This run phase has no model access")
        model = self.models[role]
        if cfg.structured_output == "json_text":
            system = json_system(system, schema)
        cap = self.cfg.limits.max_prompt_bytes + max(0, instructions_bytes) - len(system.encode())
        if cap < 0:
            raise EngineError(FailureClass.LIMIT, "prompt_budget_exhausted", "System/schema exceeds prompt budget")
        allowance = min(max(0, guidance_bytes), self.cfg.procedure.max_bytes) if self.cfg.procedure.enabled else 0
        allowance += min(max(0, skills_bytes), self.cfg.skills.max_bytes) if self.cfg.skills.enabled else 0
        wire = user.encode()
        for name, grant in (("skills", skills_bytes), ("guidance", guidance_bytes)):
            if grant <= 0 and len(wire) > cap + allowance:
                user = without_advice(user, name)
                wire = user.encode()
        if len(wire) > cap + allowance:
            # Raw refiner inputs may be shortened. Never slice grounded evidence after it was counted.
            marker = b"\n[TRUNCATED: prompt byte limit]"
            if "<<<FILE " in user or cap + allowance <= len(marker):
                raise EngineError(FailureClass.LIMIT, "prompt_budget_exhausted", "Prompt exceeds available bytes")
            user = wire[:cap + allowance - len(marker)].decode(errors="ignore") + marker.decode()
        raw: AIMessage | None = None
        ok = sent = False
        failure: Exception | None = None
        counts: Counts | None = None
        reason = ""
        held = Charge(max(1, (len(system.encode()) + len(user.encode())) // 4), cfg.max_output_tokens)
        scope, lane = call_context.get()
        retry_key, delay = provider_key(cfg), 0
        guard = admission_guard.get()
        if guard:
            guard()
        admission = time.monotonic()
        reservation, role_cursor, scope_cursor = self.ledger.reserve(role=role, model=cfg.model, scope=scope,
            input_tokens=held.incoming, output_tokens=held.outgoing, max_calls=self.cfg.limits.max_llm_calls,
            max_tokens=self.cfg.limits.max_total_tokens, check_wait=guard,
            retry_key=retry_key, wait_limit_s=self.cfg.limits.max_active_seconds)
        started = time.monotonic()
        try:
            messages = [SystemMessage(content=system), HumanMessage(content=user)]
            remaining = guard() if guard else None
            sent = True
            if cfg.structured_output == "json_text":
                # Command calls own the deadline and must finish tree cleanup before retry.
                options: dict[str, Any] = {"pipeline_cursor": role_cursor, "pipeline_scope_cursor": scope_cursor, "pipeline_scope": scope} if cfg.provider == "scripted" else {}
                if cfg.provider == "command":
                    timeout = min(cfg.timeout_s, remaining) if remaining is not None else cfg.timeout_s
                    raw = model.invoke(messages, pipeline_timeout_s=timeout)
                elif self.pool and isinstance(model, ManagedProvider):
                    raw = self.pool.call(lambda: model.ainvoke(messages), cfg.timeout_s, guard)
                else:
                    raw = deadline_call(lambda: model.invoke(messages, **options), cfg.timeout_s)
                assert raw is not None
                require_complete(raw, role)
                text = text_content(raw)
                parsed = schema.model_validate(proposal(text))
            else:
                runnable = model.with_structured_output(schema, method=cfg.structured_output, include_raw=True)
                if self.pool and isinstance(model, ManagedProvider):
                    result = self.pool.call(lambda: runnable.ainvoke(messages), cfg.timeout_s, guard)
                else:
                    result = deadline_call(lambda: runnable.invoke(messages), cfg.timeout_s)
                raw = result["raw"]
                if raw is not None:
                    require_complete(raw, role)
                if result["parsing_error"] or result["parsed"] is None:
                    if isinstance(result["parsing_error"], ValidationError):
                        raise result["parsing_error"]
                    raise ValueError("Return a complete response matching the requested schema.")
                parsed = schema.model_validate(result["parsed"])
            ok = True
        except Exception as exc:
            if isinstance(exc, (EngineError, TransientError, SuspendRequested, RunCancelled)):
                failure = exc
            else:
                failure, counts = response_error(exc, role, received=raw is not None)
            reason = reason_for(failure)
            if isinstance(failure, TransientError):
                delay = failure.retry_after_ms
                if guard:
                    try:
                        guard()
                    except (RunCancelled, SuspendRequested, EngineError, TimeoutError) as stopped:
                        reason = reason_for(stopped)
                        raise
            if failure is exc:
                raise
            raise failure from None
        finally:
            input_tokens, output_tokens, cached_tokens, estimated = settle(held, raw, failure, sent=sent, counts=counts)
            duration = time.monotonic() - started
            self.ledger.finish(reservation, input_tokens=input_tokens, output_tokens=output_tokens, ok=ok, duration_s=duration,
                               cached_input_tokens=cached_tokens, estimated=estimated, reason=reason,
                               retry_key=retry_key, retry_after_ms=delay)
            extra: dict[str, Any] = {}
            if delay:
                extra["retry_after_ms"] = delay
            if reason:
                extra["reason"] = reason
            if lane:
                extra["lane"] = lane
            if cached_tokens:
                extra["cached_input_tokens"] = cached_tokens
            if started - admission > 0.01:
                extra["admission_s"] = started - admission
            self.events.emit("llm_call", role=role, model=cfg.model, ok=ok, input_tokens=input_tokens,
                             output_tokens=output_tokens, duration_s=duration, estimated=estimated,
                             budget_tokens=input_tokens - cached_tokens + output_tokens,
                             max_total_tokens=self.cfg.limits.max_total_tokens, max_llm_calls=self.cfg.limits.max_llm_calls,
                             **extra)
        return Completion(parsed=parsed, usage=Usage(input_tokens=input_tokens, output_tokens=output_tokens, calls=1),
                          model=cfg.model, duration_s=duration)

"""Translate provider failures before any diagnostic can reach a repair prompt."""
from typing import Any

from pydantic import ValidationError

from scranton_pipeline.agents.output import output_truncated, validation_feedback
from scranton_pipeline.agents.settlement import Counts, reported
from scranton_pipeline.errors import (
    EngineError,
    FailureClass,
    ProviderRefused,
    RateLimited,
    TransientError,
)
from scranton_pipeline.provider_limits import hard_limit, provider_code, retry_after_ms


def _payload(exc: Exception) -> dict[str, Any]:
    # The structured parser can raise before LangChain returns an AIMessage.
    response = getattr(exc, "response", None)
    if response is not None and getattr(response, "status_code", None) == 200:
        try:
            if len(response.content) <= 4_000_000:
                value = response.json()
                if isinstance(value, dict):
                    return value
        except (AttributeError, ValueError, RuntimeError, RecursionError):
            pass
    if isinstance(exc, ValueError) and len(exc.args) == 1 and isinstance(exc.args[0], dict):
        return {"error": exc.args[0]}
    return {}


def _counts(usage: Any) -> Counts | None:
    if not isinstance(usage, dict):
        return None
    details = usage.get("prompt_tokens_details")
    cached = details.get("cached_tokens") if isinstance(details, dict) else None
    return reported(usage.get("prompt_tokens"), usage.get("completion_tokens"), cached)


def _unsent(exc: Exception) -> bool:
    # A connection refused before dispatch is distinct from losing a response after a write.
    import httpx
    import httpx2
    from openai import APIConnectionError

    # LangChain adds a wrapper around the SDK's APIConnectionError.
    cause = exc.__cause__ if isinstance(exc.__cause__, APIConnectionError) else exc
    if not isinstance(cause, APIConnectionError):
        return False
    source = cause.__cause__
    if not isinstance(source, (httpx.ConnectError, httpx.ConnectTimeout, httpx2.ConnectError, httpx2.ConnectTimeout)):
        return False
    try:
        return cause.request.method == source.request.method and str(cause.request.url) == str(source.request.url)
    except RuntimeError:
        return False


def _status(envelope: dict[str, Any]) -> int | None:
    code = envelope.get("code")
    if type(code) is int:
        return code
    if isinstance(code, str) and len(code) == 3 and code.isascii() and code.isdigit():
        return int(code)
    return None


def response_error(exc: Exception, role: str, *, received: bool) -> tuple[EngineError | TransientError, Counts | None]:
    payload = {} if received else _payload(exc)
    counts = _counts(payload.get("usage"))
    if type(exc).__name__ == "LengthFinishReasonError":
        usage = getattr(getattr(exc, "completion", None), "usage", None)
        if counts is None and usage is not None and hasattr(usage, "model_dump"):
            counts = _counts(usage.model_dump())
        return output_truncated(role), counts
    status = getattr(exc, "status_code", None)
    envelope = payload.get("error")
    if status is None and isinstance(envelope, dict) and not payload.get("choices"):
        status = _status(envelope)
    if not received and status in (401, 403):
        return ProviderRefused("sign_in"), counts
    if not received and (status == 429 or isinstance(envelope, dict) and not payload.get("choices")):
        code = provider_code(exc, envelope)
        if hard_limit(code):
            return ProviderRefused("limit_reached"), counts
        if status == 429 or code in {"rate_limit_exceeded", "rate_limit_error"}:
            return RateLimited("Provider rate limited the request", retry_after_ms=retry_after_ms(exc)), counts
    if isinstance(exc, ValidationError) or received and isinstance(exc, ValueError):
        detail = validation_feedback(exc) if isinstance(exc, ValidationError) else str(exc)[:2000]
        return EngineError(FailureClass.LLM_OUTPUT, "output_invalid", "Invalid model output", detail=detail), counts
    if status == 408 or isinstance(status, int) and 500 <= status <= 599:
        return TransientError("Provider transport unavailable", retry_after_ms=retry_after_ms(exc)), counts
    name = type(exc).__name__.lower()
    if not received and ("connection" in name or "timeout" in name) and _unsent(exc):
        return TransientError("Provider connection could not be established"), (0, 0, 0)
    if isinstance(exc, (TimeoutError, ConnectionError)) or "connection" in name or "timeout" in name:
        return TransientError("Provider transport unavailable"), counts
    return EngineError(FailureClass.INFRASTRUCTURE, "provider_rejected", "Provider rejected the request"), counts

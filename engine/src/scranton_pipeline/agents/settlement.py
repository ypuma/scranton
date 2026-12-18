"""One source of truth for the result, usage ledger, and public model event."""
import json
from typing import Any, NamedTuple

from langchain_core.messages import AIMessage

from scranton_pipeline.agents.output import text_content
from scranton_pipeline.errors import (
    EngineError,
    ProviderRefused,
    RateLimited,
    RunCancelled,
    SuspendRequested,
    TransientError,
)

Counts = tuple[int, int, int]


class Charge(NamedTuple):
    incoming: int
    outgoing: int
    cached: int = 0
    estimated: bool = True


def reason_for(failure: Exception) -> str:
    if isinstance(failure, ProviderRefused):
        return failure.reason
    if isinstance(failure, EngineError):
        return failure.code
    if isinstance(failure, RateLimited):
        return "rate_limited"
    if isinstance(failure, RunCancelled):
        return "cancelled"
    if isinstance(failure, SuspendRequested):
        return "suspended"
    return "transport" if isinstance(failure, TransientError) else "run_time_exhausted"


def reported(incoming: Any, outgoing: Any, cached: Any) -> Counts | None:
    if type(incoming) is not int or type(outgoing) is not int or min(incoming, outgoing) < 0:
        return None
    if incoming + outgoing == 0:
        return None
    return incoming, outgoing, cached if type(cached) is int and 0 <= cached <= incoming else 0


def settle(held: Charge, raw: AIMessage | None, failure: Exception | None, *,
           sent: bool, counts: Counts | None = None) -> Charge:
    if raw is not None and (usage := raw.usage_metadata):
        details = usage.get("input_token_details") or {}
        counts = reported(usage.get("input_tokens"), usage.get("output_tokens"), details.get("cache_read")) or counts
    if counts is not None:
        return Charge(*counts, estimated=False)
    if not sent or isinstance(failure, (ProviderRefused, RateLimited)):
        return Charge(0, 0)
    if raw is None:
        return held
    text = text_content(raw)
    size = len(text.encode())
    # The SDK's error diagnostic can echo every malformed argument a second time.
    for call in (*raw.tool_calls, *raw.invalid_tool_calls):
        args = call.get("args")
        payload = args if isinstance(args, str) else json.dumps(args, ensure_ascii=False, default=str)
        size += len(payload.encode()) + len((call.get("name") or "").encode())
    # Partial counters and truncated bodies are floors. No visible output may still mean billed reasoning.
    if isinstance(failure, EngineError) and failure.code == "output_truncated":
        seen = raw.response_metadata.get("observed") or {}
        return Charge(max(held.incoming, seen.get("input_tokens", 0)),
                      max(held.outgoing, seen.get("output_tokens", 0), (size + 3) // 4))
    if not text.strip() and not raw.tool_calls and not raw.invalid_tool_calls:
        return held
    return Charge(held.incoming, max(1, size // 4))

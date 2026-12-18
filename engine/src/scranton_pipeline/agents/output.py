"""Keep proposal decoding independent of transport, retries and metering."""
import json
import re
from typing import Any

from langchain_core.messages import AIMessage
from pydantic import ValidationError

from scranton_pipeline.errors import EngineError, FailureClass

# Find arrays even when a scalar precedes the proposal. Allow incidental prose
# like "items[0]" and checklists, which cannot enclose a proposal.
_START = re.compile(r'\{|\[(?![ \t]*(?:\d+|[xX]?)[ \t]*\])')


def _unique(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    value = dict(pairs)
    if len(value) != len(pairs):
        raise ValueError("Duplicate JSON field. Return one value per field.")
    return value


def _invalid_constant(_: str) -> None:
    raise ValueError("Return finite JSON numbers only.")


def proposal(text: str) -> dict[str, Any]:
    """Accept fences and prose around one object, never descend into a broken envelope."""
    decoder = json.JSONDecoder(object_pairs_hook=_unique, parse_constant=_invalid_constant)
    result = None
    cursor = 0
    while match := _START.search(text, cursor):
        try:
            candidate, cursor = decoder.raw_decode(text, match.start())
        except (json.JSONDecodeError, RecursionError) as exc:
            raise ValueError("Malformed or incomplete JSON. Return one shorter, complete object.") from exc
        if not isinstance(candidate, dict) or result is not None:
            raise ValueError("Expected one top-level JSON object, without arrays or alternatives.")
        if candidate:
            result = candidate
    if result is None:
        raise ValueError("No JSON object in model response")
    return result


def output_truncated(role: str) -> EngineError:
    advice = " Use small, unique replacements instead of rewriting entire files." if role == "implementer" else ""
    return EngineError(FailureClass.LLM_OUTPUT, "output_truncated",
                       "Output limit reached. Return one shorter, complete JSON object." + advice)


def require_complete(message: AIMessage, role: str) -> None:
    reason = message.response_metadata.get("finish_reason") or message.response_metadata.get("stop_reason")
    if reason in ("length", "max_tokens", "max_output_tokens"):
        raise output_truncated(role)


def text_content(message: AIMessage) -> str:
    if isinstance(message.content, str):
        return message.content
    return "".join(part if isinstance(part, str) else str(part.get("text", ""))
                   for part in message.content
                   if isinstance(part, str) or part.get("type") in ("text", "output_text"))


def validation_feedback(error: ValidationError) -> str:
    issues = error.errors(include_url=False, include_context=False, include_input=False)
    return "\n".join((".".join(map(str, issue["loc"])) or "response") + ": " + issue["msg"]
                     for issue in issues[:12])[:2000]

"""Provider wait metadata. No credentials, diagnostic bodies or prompt text."""
import hashlib
import json
import math
import re
import time
from datetime import UTC
from email.utils import parsedate_to_datetime
from typing import Any

from .config import ModelConfig

MAX_DELAY_MS = 2 ** 53 - 1
_HARD_LIMITS = frozenset({
    "insufficient_quota", "credit_balance_exhausted", "organization_spend_limit_exceeded",
    "project_spend_limit_exceeded", "api_key_spend_limit_exceeded",
    "organization_usage_limit_exceeded", "enforced_spend_limit_reached",
})


def provider_key(cfg: ModelConfig) -> str:
    fields = [cfg.provider, cfg.base_url, cfg.model, cfg.api_key_env, cfg.command]
    return hashlib.sha256(json.dumps(fields, separators=(",", ":")).encode()).hexdigest()


def provider_code(exc: Exception, body: Any = None) -> str:
    if body is None:
        body = getattr(exc, "body", None)
    if isinstance(body, dict):
        body = body.get("error", body)
    data = body if isinstance(body, dict) else {}
    details = data.get("details")
    code = data.get("code") or getattr(exc, "code", None)
    if not isinstance(code, str) or code == "429":
        code = details.get("error_code") if isinstance(details, dict) else None
    kind = code or data.get("type") or getattr(exc, "type", None)
    return kind if isinstance(kind, str) else ""


def hard_limit(code: str) -> bool:
    return code in _HARD_LIMITS


_HTTP_DATE = re.compile(
    r"(?:\w{3}, \d{2} \w{3} \d{4}|\w{6,9}, \d{2}-\w{3}-\d{2}) \d{2}:\d{2}:\d{2} GMT|"
    r"\w{3} \w{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}", re.ASCII)


def _http_time(value: str) -> float | None:
    if not _HTTP_DATE.fullmatch(value):
        return None
    try:
        date = parsedate_to_datetime(value)
        return (date if date.tzinfo else date.replace(tzinfo=UTC)).timestamp()
    except (ValueError, TypeError, OverflowError, OSError):
        return None


def retry_after_ms(exc: Exception) -> int:
    headers = getattr(getattr(exc, "response", None), "headers", None)
    if headers is None or not hasattr(headers, "get"):
        return 0
    value = str(headers.get("retry-after") or headers.get("Retry-After") or "").strip()
    if value.isascii() and value.isdigit():
        digits = value.lstrip("0") or "0"
        return MAX_DELAY_MS if len(digits) > 14 else min(MAX_DELAY_MS, int(digits) * 1000)
    target = _http_time(value)
    if target is None:
        return 0
    clock = _http_time(str(headers.get("date") or headers.get("Date") or ""))
    return min(MAX_DELAY_MS, max(0, math.ceil((target - (time.time() if clock is None else clock)) * 1000)))


class ProviderWaits:
    """Recover the remaining wall-clock wait once, then use a monotonic timer."""

    def __init__(self) -> None:
        self._deadlines: dict[tuple[str, int, int], float] = {}

    @staticmethod
    def record(key: str, delay_ms: int) -> dict[str, Any]:
        return {"retry_key": key, "retry_after_ms": delay_ms,
                "retry_at_ms": min(MAX_DELAY_MS, math.ceil(time.time() * 1000) + delay_ms)}

    def remaining(self, rows: list[dict[str, Any]], key: str) -> float:
        if not key:
            return 0.0
        now = time.monotonic()
        remaining = 0.0
        for row in rows:
            if row.get("retry_key") != key:
                continue
            until = row.get("retry_at_ms")
            delay = row.get("retry_after_ms")
            if type(until) is not int or type(delay) is not int or not 0 < delay <= MAX_DELAY_MS:
                continue
            receipt = (key, until, delay)
            if receipt not in self._deadlines:
                left = min(delay, max(0, until - int(time.time() * 1000)))
                self._deadlines[receipt] = now + left / 1000
            remaining = max(remaining, self._deadlines[receipt] - now)
        return remaining

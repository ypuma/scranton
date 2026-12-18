"""Best-effort credential filtering shared by all outward text boundaries."""
import heapq
import re
import threading
from collections.abc import Callable, Iterable, Iterator
from typing import Literal

_PATTERNS = {
    "private_key": re.compile(r"-----BEGIN [^-]*PRIVATE KEY-----.*?(?:-----END [^-]*PRIVATE KEY-----|$)", re.DOTALL),
    "authorization": re.compile(r"(?i)\bauthorization[ \t]*:[ \t]*(?:basic|bearer|token)[ \t]+[^\s\"'{};,&]+"),
    "bearer": re.compile(r"(?i)\bbearer\s+[A-Za-z0-9._~+/=-]+"),
    "credential": re.compile(
        r'''(?im)(?P<line>^[ \t]*+(?:export[ \t]+)?)?(?P<pair>[?&;])?(?<!\w)["']?'''
        r'''(?:api[_-]?key|access[_-]?token|token|password|secret|authorization)["']?'''
        r'''(?P<before>[ \t]*+)(?P<separator>[:=])(?P<after>[ \t]*+)'''
        r'''(?P<value>"(?:[^"\\\r\n]|\\[^\r\n])*+(?:"|\\?(?=\r?$))|'(?:[^'\\\r\n]|\\[^\r\n])*+(?:'|\\?(?=\r?$))|[^\s"'{}\[\],; &()]+)'''
    ),
    "provider_key": re.compile(r"\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|AKIA[A-Z0-9]{16})\b"),
    "url_credentials": re.compile(r"https?://[^\s/@:]+:[^\s/@]+@"),
}
_KNOWN: set[str] = set()
_LOCK = threading.RLock()


_NAME = re.compile(r"[A-Za-z_$][\w$]*")
_ATTRIBUTE = re.compile(r"[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+")
_CONSTANTS = {"none", "true", "false", "null", "undefined"}
_TYPES = {"str", "string", "int", "float", "bool", "boolean", "bytes", "object", "any", "number"}


def _credential_is_secret(match: re.Match[str], *, in_parentheses: bool = False) -> bool:
    value = match["value"]
    if value[0] in "\"'":
        return True
    if value.casefold() in _CONSTANTS:
        return False
    end = match.end()
    text = match.string
    while end < len(text) and text[end] in " \t":
        end += 1
    following = text[end:end + 1]
    if following in ("(", "[") or _ATTRIBUTE.fullmatch(value):
        return False
    if match["separator"] == ":" and (value.casefold() in _TYPES or following == "|"):
        return False
    if not _NAME.fullmatch(value) or any(char.isdigit() for char in value) or len(value) >= 32:
        return True
    # Compact free-text pairs are data; call keyword arguments remain code bindings.
    return match["pair"] is not None or following in (";", "&") or (
        match["separator"] == "=" and not match["before"] and not match["after"]
        and not in_parentheses
    ) or (match["separator"] == ":" and match["line"] is not None)


def _secret_credentials(text: str) -> Iterator[re.Match[str]]:
    cursor = 0
    brackets: list[str] = []
    parentheses = 0
    quote = ""
    escaped = False
    for match in _PATTERNS["credential"].finditer(text):
        # Advance once across the input, retaining call context across line breaks.
        while cursor < match.start():
            char = text[cursor]
            cursor += 1
            if escaped:
                escaped = False
            elif quote:
                if char == "\\":
                    escaped = True
                elif char == quote or char in "\r\n":
                    quote = ""
            elif char in "\"'":
                quote = char
            elif char in "([{":
                brackets.append(char)
                parentheses += char == "("
            elif (char in ")]}" and brackets
                  and brackets[-1] == {")": "(", "]": "[", "}": "{"}[char]):
                parentheses -= brackets.pop() == "("
        if _credential_is_secret(match, in_parentheses=parentheses > 0):
            yield match


def _positions(text: str, value: str, at: int) -> Iterator[tuple[int, int]]:
    while at >= 0:
        yield at, at + len(value)
        at = text.find(value, at + 1)


Span = tuple[int, int]


_LABEL_END = re.compile(r"""(?:key|token|password|secret)["']?[ \t]*+[:=]""")


def _candidates(text: str) -> Iterator[tuple[str, re.Pattern[str]]]:
    # Only skip a pattern when a necessary literal is absent. Use the
    # stable part of each label, e.g. "key" covers api-key and API_KEY
    # without relying on i case folding matching re.IGNORECASE.
    if "-----BEGIN " in text:
        yield "private_key", _PATTERNS["private_key"]
    lower = text.casefold()
    colon = ":" in text
    auth = "author" in lower
    if auth and colon:
        yield "authorization", _PATTERNS["authorization"]
    if "bearer" in lower:
        yield "bearer", _PATTERNS["bearer"]
    if (colon or "=" in text) and (auth or _LABEL_END.search(lower)):
        yield "credential", _PATTERNS["credential"]
    if "sk-" in text or "gh" in text or "AKIA" in text:
        yield "provider_key", _PATTERNS["provider_key"]
    if "@" in text and "http" in text:
        yield "url_credentials", _PATTERNS["url_credentials"]


def _patterns(text: str) -> list[Iterator[Span]]:
    return [(match.span() for match in (_secret_credentials(text) if name == "credential" else pattern.finditer(text)))
            for name, pattern in _candidates(text)]


def _mask_values(text: str, known: tuple[str, ...], *, edge: Literal["start", "end"] | None = None,
                 multiline: Callable[[str], str] | None = None, patterns: bool = False) -> str:
    # Find each match in the original text so even partially overlapping values
    # are covered. Keep one location per value, not one per occurrence.
    matches = [(key, at) for key in known if (at := text.find(key)) >= 0]
    guard = max(map(len, known), default=0) - 1 if edge else 0
    labelled = _patterns(text) if patterns else []
    if not labelled and guard <= 0:
        if not matches:
            return text
        if len(matches) == 1 and not multiline:
            key, at = matches[0]
            if key[0] not in key[1:] or text.find(key, at + 1) < 0:
                return text.replace(key, "[REDACTED]")
    streams = [_positions(text, key, at) for key, at in matches]
    if labelled:
        # Match the original before inserting any replacement. A placeholder
        # can split a label or look like an index after an unquoted value.
        # Also recognize other fields if a literal supplied a quote or bracket.
        if matches and any(re.search(r"""["'\\()\[\]{}\r\n]""", key) for key, _ in matches):
            shadow = _cover(text, [_positions(text, key, at) for key, at in matches],
                            multiline=lambda raw: "-" * len(raw))
            streams.extend(_patterns(shadow))
        streams.extend(labelled)
    if guard > 0:
        # Even if extensive filtering shrinks the buffer, never expose a
        # partial credential at the outer edge of the extra context.
        streams.append(iter([(0, guard) if edge == "start" else (max(0, len(text) - guard), len(text))]))
    return _cover(text, streams, multiline)


def _cover(text: str, streams: list[Iterator[Span]], multiline: Callable[[str], str] | None) -> str:
    parts: list[str] = []
    end = start = 0
    for left, right in heapq.merge(*streams):
        if left >= end:
            if multiline and end > start:
                parts.append(multiline(text[start:end]))
            parts.append(text[end:left])
            if not multiline:
                parts.append("[REDACTED]")
            start = left
        end = max(end, right)
    if multiline and end > start:
        parts.append(multiline(text[start:end]))
    parts.append(text[end:])
    return "".join(parts)


class Redactor:
    def __init__(self, secret_values: Iterable[str] = ()) -> None:
        self.input_values = tuple(value for value in secret_values if value)
        with _LOCK:
            _KNOWN.update(self.input_values)

    @staticmethod
    def literals() -> tuple[str, ...]:
        with _LOCK:
            return tuple(_KNOWN)

    def mask_values(self, text: str) -> str:
        """Filter literal keys in user input before it becomes durable or reaches a model."""
        return _mask_values(text, self.input_values)

    @staticmethod
    def registered(value: str) -> bool:
        with _LOCK:
            return value in _KNOWN

    def mask_multiline(self, text: str) -> str:
        """Protect ranges inside a larger secret before selecting individual lines."""
        def mask(value: str) -> str:
            return re.sub(r"[^\n\r\v\f\x1c-\x1e\x85\u2028\u2029]+", "[REDACTED]", value)

        with _LOCK:
            known = tuple(_KNOWN)
        if any(len(value.splitlines(keepends=True)) > 1 and value in text for value in known):
            text = _mask_values(text, known, multiline=mask)
        if "-----BEGIN " in text:
            text = _PATTERNS["private_key"].sub(lambda match: mask(match[0]), text)
        return text

    @staticmethod
    def output_margin() -> int:
        # Leave space for labelled values and guard the outermost clipped
        # characters even when they take four UTF-8 bytes each.
        with _LOCK:
            return 8192 + 4 * max(map(len, _KNOWN), default=0)

    def redact(self, text: str, *, edge: Literal["start", "end"] | None = None) -> str:
        with _LOCK:
            known = tuple(_KNOWN)
        return _mask_values(text, known, edge=edge, patterns=True)

    def scan(self, text: str) -> list[str]:
        result = [name for name, pattern in _candidates(text)
                  if (next(_secret_credentials(text), None) is not None
                      if name == "credential" else pattern.search(text))]
        with _LOCK:
            if any(value in text for value in _KNOWN):
                result.append("known_secret")
        return result

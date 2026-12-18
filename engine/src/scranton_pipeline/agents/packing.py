"""Budget complete prompt components. A model never sees an open JSON fragment as evidence."""
import json
from dataclasses import dataclass
from typing import Any

from scranton_pipeline.tools.context import fit_evidence

Row = dict[str, Any]
_CHECKS = ("baseline", "checks", "replan_checks")


def block(path: str, content: Any) -> str:
    # JSON encoding prevents repository text from forging a delimiter.
    return f"<<<FILE path={json.dumps(path)}>>>\n{json.dumps(content, ensure_ascii=True)}\n<<<END>>>"


def without_advice(text: str, name: str) -> str:
    """Older callers may omit the separate byte grant. Remove only an entire canonical suffix."""
    prefix, sep, payload = text.rpartition(f'\n<<<FILE path="{name}">>>\n')
    if not sep or not payload.endswith("\n<<<END>>>") or '<<<FILE path="request">>>\n' not in prefix:
        return text
    try:
        value = json.loads(payload.removesuffix("\n<<<END>>>"))
    except (ValueError, RecursionError):
        return text
    if (isinstance(value, dict) and list(value) == [name] and isinstance(value[name], str)
            and prefix + "\n" + block(name, value) == text):
        return prefix
    return text


@dataclass
class Packed:
    text: str
    items: list[Row]
    incomplete: bool = False


def _shorten(value: str, length: int) -> str:
    if len(value) <= length:
        return value
    return value[:length // 4] + " [TRUNCATED] " + value[-(3 * length // 4):]


def _feedback(row: Row, length: int, *, review: bool = False) -> Row:
    if review and row.get("kind") == "review_changes":
        return {"kind": "review_changes", "message": "Address the review below."}
    result = dict(row)
    if row.get("message"):
        result["message"] = _shorten(row["message"], length)
    if row.get("details"):
        result["details"] = [_shorten(s, length) for s in row["details"]]
    if row.get("prior"):
        result["prior"] = _feedback(row["prior"], length, review=review)
    return result


def _revision(review: Row, room: int, length: int) -> Row:
    """A compact working view, independent of the complete review in the artifact."""
    result: Row = {"verdict": review["verdict"], "summary": _shorten(review.get("summary", ""), length),
                   "findings": [], "criteria": []}
    priority = {"blocking": 0, "major": 1, "minor": 3, "info": 4}
    issues = [("findings", f, priority[f["severity"]]) for f in review.get("findings", [])]
    issues.extend(("criteria", c, 2) for c in review.get("criteria", []) if c["status"] == "not_met")
    remaining = room - len(json.dumps(result)) - 48
    skipped = 0
    for key, issue, _ in sorted(issues, key=lambda x: x[2]):
        item = {k: _shorten(v, length) for k, v in issue.items()
                if k in {"severity", "path", "description", "id", "status", "evidence"} and v}
        size = len(json.dumps(item)) + 2
        if size <= remaining:
            result[key].append(item)
            remaining -= size
        else:
            skipped += 1
    if skipped:
        result["omitted"] = skipped
    return result


def _diagnostic(data: Row, cap: int) -> Packed:
    # No safe call is possible. Keep a bounded diagnostic for the caller, with no shown IDs.
    message = "[TRUNCATED: required fields exceed prompt budget]\n"
    preview: Row = {}
    for key in ("context_rounds_left", "criteria", "feedback", "validation_feedback", "task", "step"):
        if key in data:
            candidate = {**preview, key: data[key]}
            if len(message + block("request", candidate)) <= cap:
                preview = candidate
    if len(message + block("request", preview)) <= cap:
        message += block("request", preview)
    return Packed(message[:cap], [], incomplete=True)


def _trim(data: Row, room: int, omitted: list[str]) -> Row:
    """Shrink optional bulk first. The task, current step and constraints are indivisible."""
    result = dict(data)
    for key in ("previous_plan", "repo"):
        if len(block("request", result)) <= room:
            break
        if result.get(key):
            result.pop(key)
            omitted.append(key)
    for length in (2048, 512, 128, 32):
        if len(block("request", result)) <= room:
            break
        for key in ("feedback", "validation_feedback"):
            value = data.get(key)
            if isinstance(value, str):
                result[key] = _shorten(value, length)
            elif isinstance(value, dict):
                result[key] = _feedback(value, length, review=bool(data.get("review")))
        for key in _CHECKS:
            if data.get(key):
                result[key] = [{**item, "output_tail": str(item.get("output_tail", ""))[-length:]}
                               for item in data[key]]
        if data.get("review"):
            available = room - len(block("request", {**result, "review": {}}))
            result["review"] = _revision(data["review"], max(available, room // 2), length)
            if "review" not in omitted:
                omitted.append("review")
        if "log tails" not in omitted and result != data and not data.get("review"):
            omitted.append("log tails")
    return result


def _hunks(items: list[Row], room: int) -> list[Row]:
    # Give each file a chance before a long series of hunks from one file fills the review.
    first: dict[str, int] = {}
    for i, item in enumerate(items):
        first.setdefault(item.get("path", ""), i)
    leading = set(first.values())
    kept: list[int] = []
    for i in [*first.values(), *(i for i in range(len(items)) if i not in leading)]:
        size = len(json.dumps(items[i])) + (2 if kept else 0)
        if size <= room:
            kept.append(i)
            room -= size
    return [items[i] for i in sorted(kept)]


def pack(data: Row, entries: list[Row], cap: int, *, conversation: bool = False) -> Packed:
    # All blocks are ASCII on the wire. Measure each potentially large item once.
    body = block("request", data) + "\n"
    blocks = [block(str(item.get("request", {})), item) for item in entries]
    sizes = [len(piece) + 1 for piece in blocks]
    marker = ""
    if len(body) + sum(sizes) - bool(blocks) > cap:
        omitted: list[str] = []
        data = dict(data)
        hunks = data.get("hunks") or []
        if hunks:
            data["hunks"] = []
        available = max(0, cap - 96)
        evidence_size = sum(sizes) + (len(json.dumps(hunks)) - 2 if hunks else 0)
        data = _trim(data, available - min(evidence_size, 3 * available // 4), omitted)
        body = block("request", data) + "\n"
        if len(body) > cap:
            return _diagnostic(data, cap)
        if hunks:
            data["hunks"] = _hunks(hunks, available - len(body))
            if len(data["hunks"]) < len(hunks):
                omitted.append(f"{len(hunks) - len(data['hunks'])} hunks")
            body = block("request", data) + "\n"
        kept = fit_evidence(entries, sizes, available - len(body) + 1)
        if len(kept) != len(entries):
            omitted.append(f"{len(entries) - len(kept)} evidence items")
        entries = [entries[i] for i in kept]
        blocks = [blocks[i] for i in kept]
        marker = ("[TRUNCATED: evidence removed by quality, then oldest request]\n"
                  if len(omitted) == 1 and omitted[0].endswith(" evidence items")
                  else "[TRUNCATED: " + ", ".join(omitted) + "]\n")
        if len(marker) + len(body) > cap:
            marker = "[TRUNCATED]\n"
        if len(marker) + len(body) > cap:
            return _diagnostic(data, cap)
    candidates = [*entries, *[r for k in (*_CHECKS, "hunks") for r in data.get(k) or []]]
    evidence = "\n".join(blocks)
    text = marker + body + evidence
    if conversation:
        # Keep a reusable prefix without replaying prior turns or dropping evidence to pay for framing.
        turn = {key: data[key] for key in ("feedback", "validation_feedback", "context_rounds_left") if key in data}
        if turn:
            fixed = {key: value for key, value in data.items() if key not in turn}
            stable = block("request", fixed) + "\n" + (evidence + "\n" if evidence else "")
            alternate = stable + marker + block("turn", turn)
            if len(alternate) <= cap:
                text = alternate
    return Packed(text, [r for r in candidates if r.get("evidence_id")])

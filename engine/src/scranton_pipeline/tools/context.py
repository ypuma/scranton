"""Literal, byte-bounded read requests over a supplied file inventory."""
import json
from collections.abc import Iterator, Sequence
from pathlib import Path
from typing import Any

from ..config import Limits
from ..errors import EngineError, FailureClass
from ..models import ContextItem, ContextRequest
from .fs import PathPolicy, read_evidence, read_text
from .secrets import Redactor


def normalize_request(request: ContextRequest, policy: PathPolicy) -> ContextRequest:
    path = request.path.replace("\\", "/")
    while path.startswith("./"):
        path = path[2:]
    if path == ".":
        path = ""
    elif path.endswith("/"):
        path = path[:-1]
    if path:
        policy.resolve(path)
        if policy.is_protected(path):
            raise EngineError(FailureClass.SECURITY, "protected_path", "Protected path")
    elif request.path.startswith(("/", "\\")):
        raise EngineError(FailureClass.SECURITY, "unsafe_path", "Invalid relative path")
    return request.model_copy(update={"path": path})


def distinct_requests(requests: Sequence[ContextRequest], policy: PathPolicy) -> list[ContextRequest]:
    """Normalize aliases before spending the batch budget. Refusals still get individual results."""
    result = []
    seen = set()
    for request in requests:
        try:
            request = normalize_request(request, policy)
        except EngineError:
            result.append(request)
            continue
        key = (request.kind, request.path, request.query if request.kind == "search" else "",
               request.start_line if request.kind == "read" else None,
               request.end_line if request.kind == "read" else None)
        if key not in seen:
            seen.add(key)
            result.append(request)
    return result


def request_error(request: ContextRequest, redactor: Redactor) -> str:
    locator = f'{request.kind} path={json.dumps(redactor.redact(request.path), ensure_ascii=False)}'[:80]
    return locator + ': protected or invalid. Use a relative path inside the project; an empty path searches or lists the whole project.'


def _clip(content: str, cap: int) -> tuple[str, bool]:
    data = content.encode()
    if len(data) <= cap:
        return content, False
    return data[:cap].decode(errors="ignore"), True


def _read(request: ContextRequest, path: Path, limits: Limits, cap: int, redactor: Redactor) -> ContextItem:
    if not request.path:
        raise EngineError(FailureClass.IMPLEMENTATION, "not_file", "Read requires a file")
    text, cut, digest = read_evidence(path, limits.max_file_bytes)
    masked = redactor.mask_multiline(text)
    lines = masked.splitlines(keepends=True)
    total = f"{len(lines)} lines" if not cut else f"file exceeds {limits.max_file_bytes} bytes"
    start = request.start_line or 1
    if start > len(lines) and (cut or start > 1 or request.end_line):
        return ContextItem(request=request, ok=False, content="", truncated=cut,
                           note=f"Line {start} outside readable range ({total})")
    selected = "".join(lines[start - 1:request.end_line])
    safe = redactor.redact(selected)
    content, clipped = _clip(safe, cap)
    redacted = masked != text or safe != selected
    notes = []
    if clipped or request.start_line or request.end_line:
        end = start + len(content.splitlines()) - 1
        if end >= start:
            notes.append(f"Lines {start}-{end} ({total})")
        if clipped:
            # Resume on a partially shown line. Never suggest the identical request.
            partial = not content.endswith(("\n", "\r")) or (
                content.endswith("\r") and safe[len(content):].startswith("\n"))
            if partial:
                notes.append(f"Partial line {max(start, end)}")
            next_line = end if partial else end + 1
            if next_line > start:
                notes.append(f"Continue with start_line={next_line}")
            else:
                notes.append("Line exceeds byte budget. Use a narrower search")
    elif cut:
        notes.append(total)
    if redacted:
        notes.append("Redacted file. Use targeted replacements")
    return ContextItem(request=request, ok=bool(content) or not text, content=content, sha256=digest,
                       truncated=cut or clipped or redacted, note=". ".join(notes))


def _lines(text: str) -> Iterator[str]:
    # Split complete batches so a cap near the beginning doesn't allocate every line in a large file.
    start = 0
    while start < len(text):
        end = text.find("\n", start + 8192)
        if end < 0:
            yield from text[start:].splitlines()
            return
        yield from text[start:end + 1].splitlines()
        start = end + 1


def _window(line: str, query: str, width: int) -> tuple[str, bool]:
    """Show the match even deep inside minified files. Preserve partial UTF-8 boundaries."""
    start = line.find(query)
    room = width - len(query.encode()) - 6
    if start < 0 or room < 32 or len(line.encode()) <= width:
        return line, False
    before, after = line[:start].encode(), line[start + len(query):].encode()
    left = min(len(before), max(room // 2, room - len(after)))
    right = room - left
    prefix = "…" if left < len(before) else ""
    suffix = "…" if right < len(after) else ""
    return (prefix + before[len(before) - left:].decode(errors="ignore") + query
            + after[:right].decode(errors="ignore") + suffix), True


def _search(request: ContextRequest, files: Sequence[str], policy: PathPolicy, limits: Limits,
            cap: int, redactor: Redactor) -> ContextItem:
    if not request.query:
        return ContextItem(request=request, ok=False, content="", truncated=False,
                           note="Search needs a non-empty literal query")
    if len(request.query.splitlines()) != 1 or request.query.splitlines()[0] != request.query:
        return ContextItem(request=request, ok=False, content="", truncated=False,
                           note="Search for a literal on a single line, then read the surrounding lines")
    matches: list[str] = []
    used = scanned = skipped = partial = windows = 0
    reason = ""
    for rel in sorted(files):
        if request.path and rel != request.path and not rel.startswith(request.path + "/"):
            continue
        if policy.is_protected(rel):
            continue
        try:
            text, cut = read_text(policy.resolve(rel), limits.max_file_bytes)
        except (OSError, EngineError):
            skipped += 1
            continue
        scanned += 1
        partial += int(cut)
        masked = redactor.mask_multiline(text)
        if masked != text and not cut:
            partial += 1
        if request.query not in masked:
            continue
        name = redactor.redact(rel)
        for number, line in enumerate(_lines(masked), 1):
            if request.query not in line:
                continue
            if len(matches) >= limits.max_search_matches:
                reason = f"More than {limits.max_search_matches} matches"
                break
            prefix = f"{name}:{number}: "
            safe = redactor.redact(line)
            if safe != line:
                partial += 1
            width = min(max(1024, len(request.query.encode()) + 64), cap // 2, cap - used - len(prefix.encode()) - 1)
            shown, windowed = _window(safe, request.query, width)
            windows += int(windowed)
            entry = prefix + shown
            fragment, overflow = _clip(("\n" if matches else "") + entry, cap - used)
            matches.append(fragment)
            used += len(fragment.encode())
            if overflow:
                reason = f"Search limited to {cap} bytes"
                break
        if reason:
            break
    notes = [reason] if reason else []
    if windows:
        notes.append(f"Showing a window around {windows} long-line matches")
    if skipped or partial:
        notes.append(f"{scanned} files read, {skipped} skipped (unavailable or non-text), {partial} partial")
    return ContextItem(request=request, ok=True, content="".join(matches),
                       truncated=bool(notes), note=". ".join(notes))


def _fulfil(request: ContextRequest, *, policy: PathPolicy, files: Sequence[str], limits: Limits,
            cap: int, redactor: Redactor) -> ContextItem:
    if cap <= 0:
        return ContextItem(request=request, ok=False, content="", truncated=True, note="Context budget exhausted")
    if request.kind == "read":
        return _read(request, policy.resolve(request.path) if request.path else policy.root, limits, cap, redactor)
    if request.kind == "search":
        return _search(request, files, policy, limits, cap, redactor)
    prefix = request.path + "/" if request.path else ""
    entries = {rel[len(prefix):].split("/")[0] for rel in files
               if rel.startswith(prefix) and not policy.is_protected(rel)}
    content, clipped = _clip(redactor.redact("\n".join(sorted(entries))), cap)
    return ContextItem(request=request, ok=True, content=content, truncated=clipped,
                       note=f"Listing limited to {cap} bytes. List a subdirectory" if clipped else "")


def fulfil(requests: Sequence[ContextRequest], *, workspace: Path, policy: PathPolicy, files: Sequence[str],
           limits: Limits, redactor: Redactor) -> list[ContextItem]:
    from scranton_pipeline.grounding import context_id

    remaining = limits.max_context_bytes
    results = []
    for request in requests:
        try:
            request = normalize_request(request, policy)
        except EngineError:
            item = ContextItem(request=request, ok=False, content="", truncated=False, note=request_error(request, redactor))
        else:
            try:
                item = _fulfil(request, policy=policy, files=files, limits=limits,
                               cap=min(remaining, limits.max_context_item_bytes), redactor=redactor)
            except (OSError, EngineError) as exc:
                note = redactor.redact(str(exc)) if isinstance(exc, EngineError) else "Path unavailable"
                item = ContextItem(request=request, ok=False, content="", truncated=False, note=note)
        remaining -= len(item.content.encode())
        results.append(item.model_copy(update={"evidence_id": context_id(item.model_dump(mode="json"))}))
    return results


def unique_evidence(entries: Sequence[dict[str, Any]]) -> list[dict[str, Any]]:
    unique: dict[str | int, dict[str, Any]] = {}
    for index, item in enumerate(entries):
        # Without a locator, no shared request identity can be inferred.
        key = json.dumps(item["request"], sort_keys=True) if "request" in item else index
        previous = unique.get(key)
        # Repeated automatic prereads must not manufacture recency on every turn.
        if previous and item.get("python_read") and all(
            item.get(k) == previous.get(k) for k in ("sha256", "content", "ok", "truncated", "note")
        ):
            unique[key] = {**previous, "python_read": True}
            continue
        unique.pop(key, None)
        unique[key] = {**item, **({"python_read": True} if item.get("python_read") or (previous or {}).get("python_read") else {})}
    return list(unique.values())


def retention_order(entries: Sequence[dict[str, Any]]) -> list[int]:
    def priority(index: int) -> tuple[int, int]:
        item = entries[index]
        request = item.get("request", {})
        targeted = request.get("kind") == "read" and (request.get("start_line") or request.get("end_line"))
        if not item.get("ok"):
            return 0, index
        if item.get("python_read"):
            return (1 if item.get("truncated") else 3), index
        return (3 if targeted else 2), index

    return sorted(range(len(entries)), key=priority, reverse=True)


def fit_evidence(entries: Sequence[dict[str, Any]], sizes: Sequence[int], room: int) -> list[int]:
    """Pack in quality and recency order, then present retained items in their original order."""
    kept = []
    for index in retention_order(entries):
        if sizes[index] <= room:
            kept.append(index)
            room -= sizes[index]
    return sorted(kept)

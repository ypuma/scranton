"""Skill library directory: locked read-modify-write, revision snapshots, journal and human controls."""
import json
from collections.abc import Callable, Iterator
from contextlib import contextmanager, suppress
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from pydantic import ValidationError

from scranton_pipeline.errors import EngineError, FailureClass
from scranton_pipeline.observability import _rows
from scranton_pipeline.public_records import redact_record
from scranton_pipeline.skills import history
from scranton_pipeline.skills.model import Library, Mode, Skill, Status, problems
from scranton_pipeline.tools._locking import file_lock
from scranton_pipeline.tools.fs import write_bytes_atomic
from scranton_pipeline.tools.secrets import Redactor

KEEP_REVISIONS = 50
# Retired skills are the rejection memory; the oldest beyond this are dropped (journal and snapshots keep them).
KEEP_RETIRED = 200
Change = dict[str, Any]


def invalid(message: str, detail: str = "", code: str = "invalid_skills") -> EngineError:
    return EngineError(FailureClass.INVALID_INPUT, code, message, detail=detail)


def checked(directory: Path) -> Path:
    directory = Path(directory)
    for path in (directory, directory / "library.json", directory / "revisions", directory / ".lock",
                 directory / history.PENDING, directory / history.JOURNAL, directory / history.REJECTED):
        if path.is_symlink() or path.is_junction():
            raise invalid("Skill library path cannot be a link")
    if directory.exists() and not directory.is_dir():
        raise invalid("Skill library path is not a directory")
    return directory


@contextmanager
def locked(directory: Path) -> Iterator[Path]:
    directory = checked(directory)
    directory.mkdir(parents=True, exist_ok=True)
    with file_lock(directory / ".lock"):
        history.recover(directory)
        yield directory


def parse(data: bytes | str) -> Library:
    try:
        library = Library.model_validate_json(data)
    except (ValidationError, ValueError) as exc:
        raise invalid("Invalid skill library", str(exc)[:2000]) from exc
    issues = problems(library)
    if issues:
        raise invalid("Invalid skill library", "; ".join(issues)[:2000])
    return library


def read(directory: Path) -> Library:
    path = checked(directory) / "library.json"
    if not path.exists():
        return Library()
    try:
        return parse(path.read_bytes())
    except OSError as exc:
        raise invalid("Unreadable skill library") from exc


def load(directory: Path) -> Library:
    # library.json is only ever replaced atomically, so a lock-free read is consistent and creates nothing.
    return read(directory)


def write_json(path: Path, value: Any) -> None:
    write_bytes_atomic(path, json.dumps(value, ensure_ascii=True, indent=2).encode())


def experience_seq(directory: Path) -> int:
    return max((int(r.get("seq", 0)) for r in _rows(Path(directory) / "experience.jsonl")), default=0)


def records(directory: Path) -> list[dict[str, Any]]:
    return [r for r in _rows(checked(directory) / "experience.jsonl") if r.get("schema") == 1]


def journal(directory: Path, limit: int | None = None) -> list[dict[str, Any]]:
    return history.entries(checked(directory), limit=limit)


def rejections(directory: Path) -> list[Change]:
    return history.entries(checked(directory), rejected=True)


def _without_evidence(library: Library) -> dict[str, Any]:
    value = library.dump()
    for skill in value["skills"]:
        skill.pop("evidence", None)
    return value


def _prune(directory: Path) -> None:
    snapshots = sorted((int(p.stem), p) for p in (directory / "revisions").glob("*.json") if p.stem.isdigit())
    for _, path in snapshots[:-KEEP_REVISIONS]:
        path.unlink(missing_ok=True)


def _drop_retired(library: Library) -> None:
    retired = sorted((s for s in library.skills if s.status == "retired" and not s.locked), key=lambda s: (s.changed_at, s.id))
    dropped = {s.id for s in retired[:max(0, len(retired) - KEEP_RETIRED)]}
    if not dropped:
        return
    library.skills = [s for s in library.skills if s.id not in dropped]
    for skill in library.skills:
        # A retired skill is never suppressed or retired again, so a reference to a dropped one carries no behaviour.
        if any(i in dropped for i in skill.supersedes):
            skill.supersedes = [i for i in skill.supersedes if i not in dropped]


def mutate(directory: Path, fn: Callable[[Library], list[Change] | None], *, action: str, by: str,
           expected_revision: int | None = None) -> Library:
    """Apply fn to a private copy; only status/text/settings changes create a revision and journal rows."""
    with locked(directory) as root:
        before = read(root)
        # Compare under the same lock as the change, even for no-op commands.
        if expected_revision is not None and before.revision != expected_revision:
            raise invalid("The skill library changed. Review the current revision before trying again.", code="stale_revision")
        after = before.model_copy(deep=True)
        changes = fn(after) or []
        _drop_retired(after)
        if after.dump() == before.dump() and not changes:
            return before
        if _without_evidence(after) == _without_evidence(before) and not changes:
            # Evidence numbers are display data recomputed from experience; refreshing them is not a change.
            write_json(root / "library.json", parse(json.dumps(after.dump())).dump())
            return after
        after.revision = before.revision + 1
        candidate = parse(json.dumps(after.dump()))
        data = json.dumps(candidate.dump(), ensure_ascii=True, indent=2).encode()
        write_bytes_atomic(root / "revisions" / f"{candidate.revision}.json", data)
        rows = []
        redactor = Redactor()
        ts = datetime.now(UTC).isoformat()
        for change in changes or [{}]:
            row = {"ts": ts, "revision": candidate.revision, "action": change.get("action", action), "by": by,
                   **{k: v for k, v in change.items() if k != "action" and v not in (None, "", {})}}
            rows.append(redact_record(row, redactor))
        history.commit(root, candidate.revision, rows, library=data)
        with suppress(OSError):  # Retention is retried at the next revision.
            _prune(root)
        return candidate


def set_status(skill: Skill, status: Status, reason: str, seq: int) -> Change:
    previous = skill.status
    skill.status = status
    skill.reason = reason[:400]
    skill.changed_at = seq
    return {"action": {"trial": "trial", "active": "promote", "retired": "retire", "proposed": "propose"}[status],
            "skill": skill.id, "from": previous, "reason": skill.reason, "evidence": skill.evidence}


def snapshot(directory: Path, revision: int) -> Library:
    if revision == 0:
        return Library()
    path = checked(directory) / "revisions" / f"{revision}.json"
    if revision < 0 or not path.is_file():
        raise invalid("Unknown or pruned library revision", code="unknown_revision")
    return parse(path.read_bytes())


def rollback(directory: Path, to: int | None = None, *, by: str = "human", expected_revision: int | None = None) -> Library:
    def restore(library: Library) -> list[Change]:
        target = library.revision - 1 if to is None else to
        if target >= library.revision:
            raise invalid("Rollback target must be an earlier revision", code="unknown_revision")
        old = snapshot(directory, target)
        before = {s.id: s for s in library.skills}
        seq = experience_seq(directory)
        for skill in old.skills:
            previous = before.get(skill.id)
            if previous is None or previous.status != skill.status:
                # Existing experience led to the decision being undone; the restored status starts a fresh window.
                skill.changed_at = seq
            else:
                skill.changed_at = previous.changed_at
        # The mode is the operator's switch and changes only through configure; a rollback restores skills.
        library.skills = old.skills
        return [{"action": "rollback", "to": target}]
    return mutate(directory, restore, action="rollback", by=by, expected_revision=expected_revision)


def _human(directory: Path, skill_id: str, action: str, allowed: set[str] | None,
           edit: Callable[[Skill, int], Change | None], expected_revision: int | None) -> Library:
    def apply(library: Library) -> list[Change]:
        skill = library.get(skill_id)
        if skill is None:
            raise invalid("Unknown skill id", code="unknown_skill")
        if allowed is not None and skill.status not in allowed:
            raise invalid(f"Cannot {action} a {skill.status} skill", code="invalid_transition")
        change = edit(skill, experience_seq(directory))
        return [] if change is None else [{**change, "action": action}]
    return mutate(directory, apply, action=action, by="human", expected_revision=expected_revision)


def approve(directory: Path, skill_id: str, *, expected_revision: int | None = None) -> Library:
    return _human(directory, skill_id, "approve", {"proposed"}, lambda s, seq: set_status(s, "trial", "approved", seq), expected_revision)


def reject(directory: Path, skill_id: str, *, expected_revision: int | None = None) -> Library:
    return _human(directory, skill_id, "reject", {"proposed"}, lambda s, seq: set_status(s, "retired", "rejected", seq), expected_revision)


def disable(directory: Path, skill_id: str, *, expected_revision: int | None = None) -> Library:
    return _human(directory, skill_id, "disable", {"proposed", "trial", "active"}, lambda s, seq: set_status(s, "retired", "human", seq), expected_revision)


def _lock(value: bool) -> Callable[[Skill, int], Change | None]:
    def edit(skill: Skill, seq: int) -> Change | None:
        if skill.locked == value:
            return None
        skill.locked = value
        return {"skill": skill.id}
    return edit


def lock(directory: Path, skill_id: str, *, expected_revision: int | None = None) -> Library:
    return _human(directory, skill_id, "lock", None, _lock(True), expected_revision)


def unlock(directory: Path, skill_id: str, *, expected_revision: int | None = None) -> Library:
    return _human(directory, skill_id, "unlock", None, _lock(False), expected_revision)


def configure(directory: Path, mode: Mode, *, expected_revision: int | None = None) -> Library:
    def apply(library: Library) -> list[Change]:
        # Callers treat library.json as the on-switch, so configuring a fresh library always writes it.
        if library.settings.mode == mode and (Path(directory) / "library.json").exists():
            return []
        previous = library.settings.mode
        library.settings.mode = mode
        return [{"action": "configure", "mode": mode, "from": previous}]
    return mutate(directory, apply, action="configure", by="human", expected_revision=expected_revision)

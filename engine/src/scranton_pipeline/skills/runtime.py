"""Per-run skill arms, the pinned copy and prompt rendering; advisory text only."""
import hashlib
import json
from collections.abc import Sequence
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal, Protocol

from pydantic import Field, SerializerFunctionWrapHandler, ValidationError, model_serializer

from scranton_pipeline.errors import EngineError, FailureClass
from scranton_pipeline.models import StrictModel
from scranton_pipeline.skills.model import CITATION, Library, Mode, digest, omit_measurement

if TYPE_CHECKING:
    from scranton_pipeline.config import SkillsConfig

HEADER = "Learned skills (advisory - the rules and the schema always win)"
Arm = Literal["treatment", "control", "shown", "holdout", "suppressed"]
RENDERED = frozenset({"treatment", "shown"})


class PinnedSkill(StrictModel):
    id: str
    title: str
    body: str
    situation: str
    status: Literal["trial", "active"]
    rank: int = Field(ge=0)
    measured_in: str | None = None

    @model_serializer(mode="wrap")
    def _omit_unset_measurement(self, handler: SerializerFunctionWrapHandler) -> dict[str, Any]:
        # Pinned copies of libraries without cross-situation skills keep their digest.
        return omit_measurement(handler(self))


class Pinned(StrictModel):
    schema_version: Literal[1] = Field(default=1, alias="schema")
    revision: int = Field(ge=0)
    mode: Mode
    arms: dict[str, Arm]
    skills: list[PinnedSkill]

    def dump(self) -> dict[str, Any]:
        return self.model_dump(mode="json", by_alias=True)


class Renderable(Protocol):
    @property
    def id(self) -> str: ...
    @property
    def title(self) -> str: ...
    @property
    def body(self) -> str: ...


def unit(run_id: str, skill_id: str, salt: str) -> float:
    return int(hashlib.sha256(f"{run_id}:{skill_id}:{salt}".encode()).hexdigest()[:8], 16) / 2**32


def assign(library: Library, run_id: str, cfg: "SkillsConfig") -> dict[str, Arm]:
    observe = library.settings.mode == "observe" and not cfg.force
    result: dict[str, Arm] = {}
    for skill in library.skills:
        if skill.status == "trial":
            result[skill.id] = "control" if observe else "treatment" if cfg.force or unit(run_id, skill.id, "trial") < cfg.trial_fraction else "control"
    suppressed = {old for s in library.skills if result.get(s.id) == "treatment" for old in s.supersedes}
    for skill in library.skills:
        if skill.status == "active":
            result[skill.id] = ("suppressed" if skill.id in suppressed else "holdout" if observe
                                or (not cfg.force and unit(run_id, skill.id, "holdout") < cfg.holdout_fraction) else "shown")
    return result


def pin(library: Library, run_id: str, cfg: "SkillsConfig") -> Pinned | None:
    if library.settings.mode == "off":
        return None
    arms = assign(library, run_id, cfg)
    rendered = [s for s in library.skills if arms.get(s.id) in RENDERED]
    rendered.sort(key=lambda s: (s.status != "active", -float(s.evidence.get("p_better") or 0), s.id))
    return Pinned(revision=library.revision, mode=library.settings.mode, arms=arms,
                  skills=[PinnedSkill(id=s.id, title=s.title, body=s.body, situation=s.situation,
                                      status="active" if s.status == "active" else "trial", rank=i, measured_in=s.measured_in)
                          for i, s in enumerate(rendered)])


def identity(pinned: Pinned | None) -> dict[str, Any]:
    if pinned is None:
        return {"enabled": False}
    return {"enabled": True, "revision": pinned.revision, "digest": digest(pinned.dump())}


def write(run_dir: Path, pinned: Pinned | None) -> dict[str, Any]:
    from scranton_pipeline.nodes.workflow import json_write
    if pinned is not None:
        json_write(run_dir / "artifacts" / "skills.json", pinned.dump())
    return identity(pinned)


def changed() -> EngineError:
    return EngineError(FailureClass.INVALID_INPUT, "skills_changed", "Pinned skills digest does not match artifacts/skills.json")


def pinned(run_dir: Path, enabled: bool) -> Pinned | None:
    if not enabled:
        return None
    recorded = json.loads((run_dir / "run.json").read_text(encoding="utf-8")).get("skills")
    if recorded == {"enabled": False}:
        return None
    try:
        copy = Pinned.model_validate_json((run_dir / "artifacts" / "skills.json").read_bytes())
    except (OSError, ValidationError, ValueError):
        raise changed() from None
    if recorded != identity(copy):
        raise changed()
    return copy


def block(text: str) -> str:
    """The prompt block a rendered skills text becomes (JSON-encoded, ASCII-escaped, wrapped)."""
    from scranton_pipeline.agents.prompts import block as file_block
    return "\n" + file_block("skills", {"skills": text})


def size(text: str) -> int:
    """Bytes a rendered skills text takes in a prompt; the one measure for rendering, admission and consolidation."""
    return len(block(text).encode())


def render(skills: Sequence[Renderable], max_bytes: int) -> tuple[str, list[str]]:
    if not skills or size(HEADER) > max_bytes:
        return "", []
    text, ids = HEADER, []
    for skill in skills:
        # Learned advice cannot masquerade as a grounding citation.
        line = CITATION.sub("[not evidence]", f"- [{skill.id}] {skill.title}: {skill.body}")
        if size(text + "\n" + line) > max_bytes:
            break
        text += "\n" + line
        ids.append(skill.id)
    return (text, ids) if ids else ("", [])


def text(pinned: Pinned | None, situation: str, max_bytes: int) -> tuple[str, list[str]]:
    if pinned is None:
        return "", []
    matching = sorted((s for s in pinned.skills if s.situation == situation), key=lambda s: s.rank)
    return render(matching, max_bytes)


def status(pinned: Pinned | None) -> dict[str, Any]:
    if pinned is None:
        return {"enabled": False, "revision": None, "mode": None, "shown": 0, "trial": 0}
    return {"enabled": True, "revision": pinned.revision, "mode": pinned.mode, "shown": len(pinned.skills),
            "trial": sum(arm in {"treatment", "control"} for arm in pinned.arms.values())}

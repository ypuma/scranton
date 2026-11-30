"""Skill library records, text rules and canonical digests."""
import hashlib
import json
import re
import unicodedata
from typing import Annotated, Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    SerializerFunctionWrapHandler,
    StrictStr,
    field_validator,
    model_serializer,
)

from scranton_pipeline.models import LlmModel
from scranton_pipeline.procedure import VOCABULARY

SIGNAL = r"^(violation:[a-z_]{1,40}|next:[a-z_.]{1,40}|fail:[a-z_]{1,40})$"
SKILL_ID = r"^[a-z][a-z0-9-]{2,47}$"
CITATION = re.compile(r"[EKH]-[0-9a-f]{10}")
MAX_SKILLS = 64
MAX_TRIAL = 3
Status = Literal["proposed", "trial", "active", "retired"]
Mode = Literal["off", "observe", "propose", "auto"]
Signal = Annotated[StrictStr, Field(pattern=SIGNAL)]
SkillId = Annotated[StrictStr, Field(pattern=SKILL_ID)]


class Record(BaseModel):
    # Mutable so store mutations can edit a private deep copy; assignment is still validated.
    model_config = ConfigDict(extra="forbid", populate_by_name=True, validate_assignment=True)


class Origin(Record):
    by: Literal["learner", "human"] = "human"
    revision: int = Field(default=0, ge=0)
    rationale: str = Field(default="", max_length=400)
    gap: dict[str, Any] = Field(default_factory=dict)


class Skill(Record):
    id: SkillId
    title: StrictStr = Field(min_length=1, max_length=80)
    body: StrictStr = Field(min_length=1, max_length=600)
    # Where the skill is shown; measured_in (None: the same situation) is where its signal is counted.
    situation: StrictStr
    signal: Signal
    measured_in: StrictStr | None = None
    status: Status = "proposed"
    goal: Literal["improve", "consolidate"] = "improve"
    supersedes: list[SkillId] = Field(default_factory=list, max_length=4)
    locked: bool = False
    origin: Origin = Field(default_factory=Origin)
    reason: str = Field(default="", max_length=400)
    evidence: dict[str, Any] = Field(default_factory=dict)
    # Experience sequence at the last status change; gap cooldowns count opportunities after it.
    changed_at: int = Field(default=0, ge=0)

    @field_validator("situation", "measured_in")
    @classmethod
    def known_situation(cls, value: str | None) -> str | None:
        if value is not None and value not in VOCABULARY:
            raise ValueError("situation must be a procedure vocabulary member")
        return value

    @model_serializer(mode="wrap")
    def _omit_unset_measurement(self, handler: SerializerFunctionWrapHandler) -> dict[str, Any]:
        # Libraries without cross-situation skills keep their exact bytes and digests.
        return omit_measurement(handler(self))

    @property
    def measured(self) -> str:
        return self.measured_in or self.situation

    @property
    def target(self) -> tuple[str, str]:
        return self.measured, self.signal


class Settings(Record):
    mode: Mode = "auto"


class Library(Record):
    schema_version: Literal[1] = Field(default=1, alias="schema")
    revision: int = Field(default=0, ge=0)
    settings: Settings = Field(default_factory=Settings)
    skills: list[Skill] = Field(default_factory=list)

    def get(self, skill_id: str) -> Skill | None:
        return next((s for s in self.skills if s.id == skill_id), None)

    def dump(self) -> dict[str, Any]:
        return self.model_dump(mode="json", by_alias=True)


class SkillProposal(LlmModel):
    action: Literal["create", "revise", "merge", "none"]
    # Where the learner wants the skill shown; admission checks it, the target stays Python's.
    situation: str | None = Field(default=None, max_length=64)
    supersedes: list[str] = Field(default_factory=list, max_length=4)
    title: str = Field(default="", max_length=80)
    body: str = Field(default="", max_length=600)
    rationale: str = Field(default="", max_length=400)


def omit_measurement(value: dict[str, Any]) -> dict[str, Any]:
    if value.get("measured_in", 0) is None:
        del value["measured_in"]
    return value


def text_problems(label: str, text: str, limit: int) -> list[str]:
    result = []
    if len(text) > limit:
        result.append(f"Text exceeds {limit} characters: {label}.")
    if any(unicodedata.category(c) in {"Cc", "Cf", "Cs"} for c in text):
        result.append(f"Text contains control characters: {label}.")
    if "<<<" in text or ">>>" in text:
        result.append(f"Text contains prompt delimiters: {label}.")
    if CITATION.search(text):
        result.append(f"Text contains an evidence-shaped token: {label}.")
    return result


def problems(library: Library) -> list[str]:
    result: list[str] = []
    ids = [s.id for s in library.skills]
    for duplicate in sorted({i for i in ids if ids.count(i) > 1}):
        result.append(f"Duplicate skill id: {duplicate}.")
    for skill in library.skills:
        for label, text, limit in (("title", skill.title, 80), ("body", skill.body, 600), ("rationale", skill.origin.rationale, 400)):
            result.extend(text_problems(f"{skill.id}.{label}", text, limit))
        for other in skill.supersedes:
            if other not in ids or other == skill.id:
                result.append(f"Superseded skill does not exist: {skill.id} -> {other}.")
    live = [s for s in library.skills if s.status != "retired"]
    if len(live) > MAX_SKILLS:
        result.append(f"Library exceeds {MAX_SKILLS} non-retired skills.")
    trial = [s for s in library.skills if s.status == "trial"]
    if len(trial) > MAX_TRIAL:
        result.append(f"Library exceeds {MAX_TRIAL} trial skills.")
    situations = [s.situation for s in trial]
    for situation in sorted({s for s in situations if situations.count(s) > 1}):
        result.append(f"More than one trial skill in situation: {situation}.")
    targets = [s.target for s in trial]
    for target in sorted({t for t in targets if targets.count(t) > 1}):
        result.append(f"More than one trial skill for target: {target[0]} {target[1]}.")
    return result


def canonical(value: Any) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")


def digest(value: Any) -> str:
    return hashlib.sha256(canonical(value)).hexdigest()


def skill_id(title: str, content: Any) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", title.casefold()).strip("-")[:40].strip("-")
    if not slug or not slug[0].isalpha():
        slug = "skill-" + slug if slug else "skill"
    return f"{slug[:40].strip('-')}-{digest(content)[:6]}"

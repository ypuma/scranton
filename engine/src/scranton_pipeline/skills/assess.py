"""Judge-free skill statistics, trial decisions and gap detection over experience records."""
import math
import re
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any

from scranton_pipeline.skills import experience, store
from scranton_pipeline.skills.model import SIGNAL, Library, Skill
from scranton_pipeline.skills.runtime import render

Record = dict[str, Any]


@dataclass(frozen=True)
class Policy:
    min_arm: int = 5
    promote: float = 0.95
    reject: float = 0.05
    harm: float = 0.97
    max_trial: int = 40
    # Trials are only judged every look_every opportunities: deciding after every run inflates false promotions.
    look_every: int = 5
    noninferior: float = 0.4
    decay: float = 0.1
    window: int = 60
    gap_window: int = 50
    gap_min_runs: int = 3
    gap_min_rate: float = 0.2
    cooldown: int = 10
    max_bytes: int = 1500
    # Recorded runs after which an undecided trial ends: a rare situation never reaches max_trial in the kept window.
    max_trial_age: int = 400


DEFAULT = Policy()
# The age is counted over kept records, so it must end a trial before its start is pruned away.
assert DEFAULT.max_trial_age < experience.KEEP_RECORDS
# Avoidable context rounds stand for extra model calls: a skill judged on one must lower context rounds over all roles.
EFFICIENCY = frozenset({"next:implement.context", "next:plan.context"})


def _log_beta(a: float, b: float) -> float:
    return math.lgamma(a) + math.lgamma(b) - math.lgamma(a + b)


@lru_cache(maxsize=65536)
def prob_better(clean_t: int, n_t: int, clean_c: int, n_c: int) -> float:
    """P(p_t > p_c) for independent Beta(1 + clean, 1 + n - clean) posteriors (exact finite sum)."""
    a_t, b_t = 1 + clean_t, 1 + n_t - clean_t
    a_c, b_c = 1 + clean_c, 1 + n_c - clean_c
    total = sum(math.exp(_log_beta(a_c + i, b_c + b_t) - math.log(b_t + i) - _log_beta(1 + i, b_t) - _log_beta(a_c, b_c))
                for i in range(a_t))
    return min(1.0, max(0.0, total))


def situations(record: Record) -> set[str]:
    return {str(c.get("situation")) for c in record.get("calls", [])}


def hit(record: Record, situation: str, signal: str) -> bool:
    return any(c.get("situation") == situation and signal in c.get("signals", []) for c in record.get("calls", []))


def rounds(record: Record) -> int:
    """Context rounds of every role in one run (the structural first planner round is in both arms alike)."""
    return sum(str(c.get("situation", "")).endswith(".context") for c in record.get("calls", []))


def _tally(rows: Iterable[Record], skill: Skill) -> dict[str, Any]:
    rows = list(rows)
    return {"n": len(rows), "clean": sum(not hit(r, *skill.target) for r in rows),
            "ok": sum(r.get("status") == "succeeded" for r in rows), "calls": sum(int(r.get("llm_calls", 0)) for r in rows),
            "tokens": sum(int(r.get("tokens") or 0) for r in rows), "rounds": sum(rounds(r) for r in rows)}


def opportunities(skill: Skill, records: Sequence[Record], arms: tuple[str, str]) -> list[Record]:
    # Experience from before the last status change belongs to the decision that change made (or a rollback undid).
    # A run is a chance only when the skill could have been shown and its target could have been hit.
    # Observe-period runs show nothing (every arm is control or holdout), so they judge no skill.
    chances = [r for r in records if int(r.get("seq", 0)) > skill.changed_at and r.get("mode") != "observe"
               and r.get("arms", {}).get(skill.id) in arms and {skill.situation, skill.measured} <= situations(r)]
    return sorted(chances, key=lambda r: int(r.get("seq", 0)))


def evidence(skill: Skill, records: Sequence[Record], arms: tuple[str, str], window: int | None = None) -> dict[str, Any]:
    chances = opportunities(skill, records, arms)
    if window is not None:
        chances = chances[-window:]
    t = _tally((r for r in chances if r["arms"][skill.id] == arms[0]), skill)
    c = _tally((r for r in chances if r["arms"][skill.id] == arms[1]), skill)
    return {"treatment": {k: t[k] for k in ("n", "clean", "ok")}, "control": {k: c[k] for k in ("n", "clean", "ok")},
            "p_better": round(prob_better(t["clean"], t["n"], c["clean"], c["n"]), 6),
            "p_harm": round(prob_better(c["ok"], c["n"], t["ok"], t["n"]), 6),
            "calls_t": round(t["calls"] / t["n"], 3) if t["n"] else None,
            "calls_c": round(c["calls"] / c["n"], 3) if c["n"] else None,
            "rounds_t": round(t["rounds"] / t["n"], 3) if t["n"] else None,
            "rounds_c": round(c["rounds"] / c["n"], 3) if c["n"] else None,
            "tokens_t": round(t["tokens"] / t["n"], 3) if t["n"] else None,
            "tokens_c": round(c["tokens"] / c["n"], 3) if c["n"] else None}


def verdict(t: dict[str, int], c: dict[str, int], goal: str, policy: Policy = DEFAULT, *,
            efficiency: bool = False) -> tuple[str, str]:
    """Trial decision over arm tallies {n, clean, ok} of a looked-at prefix; harm is checked before benefit.

    With efficiency, the tallies also carry rounds: the treatment arm must need fewer context rounds per run, summed over
    roles, to be promoted. Total model calls vary with unrelated repairs and check failures; rounds do not.
    """
    unsaved = False
    if t["n"] >= policy.min_arm and c["n"] >= policy.min_arm:
        if prob_better(c["ok"], c["n"], t["ok"], t["n"]) >= policy.harm:
            return "retire", "harmful"
        p_better = prob_better(t["clean"], t["n"], c["clean"], c["n"])
        if p_better >= policy.promote:
            # A round moved from one role to another is no saving (means compared without rounding).
            if not efficiency or t["rounds"] * c["n"] < c["rounds"] * t["n"]:
                return "promote", "better"
            unsaved = True
        elif p_better <= policy.reject:
            return "retire", "worse"
    if t["n"] + c["n"] >= policy.max_trial:
        if goal == "consolidate" and prob_better(t["clean"], t["n"], c["clean"], c["n"]) >= policy.noninferior:
            return "promote", "noninferior"
        return "retire", "no_saving" if unsaved else "no_measurable_effect"
    return "keep", ""


def looked(n: int, policy: Policy = DEFAULT) -> int:
    """Length of the prefix a trial is judged on: a multiple of look_every, or exactly max_trial."""
    if n >= policy.max_trial:
        return policy.max_trial
    return n // policy.look_every * policy.look_every


def decide(skill: Skill, records: Sequence[Record], policy: Policy = DEFAULT) -> tuple[str, str, dict[str, Any]]:
    if skill.status == "trial":
        arms = ("treatment", "control")
        chances = opportunities(skill, records, arms)
        ev = evidence(skill, chances, arms)
        # A pure function of the ordered opportunities: batch ingestion cannot skip a look, re-running cannot add one.
        prefix = chances[:looked(len(chances), policy)]
        ev["looked"] = len(prefix)
        tallies = [_tally((r for r in prefix if r["arms"][skill.id] == arm), skill) for arm in arms]
        decision, reason = verdict(tallies[0], tallies[1], skill.goal, policy, efficiency=skill.signal in EFFICIENCY)
        newest = max((int(r.get("seq", 0)) for r in records), default=0)
        if decision == "keep" and newest - skill.changed_at >= policy.max_trial_age:
            # Too rare to reach max_trial in time: judged once on every opportunity it has, like at the cap.
            t, c = (_tally((r for r in chances if r["arms"][skill.id] == arm), skill) for arm in arms)
            decision, reason = "retire", "too_rare"
            if (skill.goal == "consolidate" and min(t["n"], c["n"]) >= policy.min_arm
                    and prob_better(t["clean"], t["n"], c["clean"], c["n"]) >= policy.noninferior):
                decision, reason = "promote", "noninferior"
    elif skill.status == "active":
        ev = evidence(skill, records, ("shown", "holdout"), policy.window)
        decision, reason = "keep", ""
        if min(ev["treatment"]["n"], ev["control"]["n"]) >= policy.min_arm:
            # A skill that breaks runs can be promoted by chance; the hold-out is the only check left after that.
            if ev["p_harm"] >= policy.harm:
                decision, reason = "retire", "harmful"
            elif ev["p_better"] <= policy.decay:
                decision, reason = "retire", "decayed"
    else:
        return "keep", "", dict(skill.evidence)
    if decision == "retire" and skill.locked:
        return "keep", "locked", ev
    return decision, reason, ev


def apply(library_dir: Path, policy: Policy = DEFAULT, *, assessment_id: str | None = None) -> dict[str, Any]:
    promoted: list[str] = []
    retired: list[str] = []

    def update(library: Library) -> list[store.Change]:
        if library.settings.mode == "off":
            return []
        rows = store.records(library_dir)
        seq = max((int(r.get("seq", 0)) for r in rows), default=0)
        decisions = {s.id: decide(s, rows, policy) for s in library.skills if s.status in {"trial", "active"}}
        changes: list[store.Change] = []
        for skill in library.skills:
            if skill.id in decisions:
                skill.evidence = decisions[skill.id][2]
        if library.settings.mode == "observe":
            return []
        for skill in library.skills:
            decision, reason, _ = decisions.get(skill.id, ("keep", "", {}))
            if skill.status == "retired" or decision == "keep":
                continue
            if decision == "promote":
                changes.append(store.set_status(skill, "active", reason, seq))
                promoted.append(skill.id)
                for old in skill.supersedes:
                    previous = library.get(old)
                    if previous is not None and previous.status != "retired" and not previous.locked:
                        changes.append(store.set_status(previous, "retired", f"superseded_by:{skill.id}", seq))
                        retired.append(previous.id)
            else:
                changes.append(store.set_status(skill, "retired", reason, seq))
                retired.append(skill.id)
        if assessment_id:
            for change in changes:
                change["assessment_id"] = assessment_id
        return changes

    library = store.mutate(library_dir, update, action="assess", by="assess")
    return {"promoted": promoted, "retired": retired, "revision": library.revision}


SPECIFICITY = {"violation": 0, "next": 1, "fail": 2}


def trial_situations(library: Library) -> set[str]:
    """Situations a trial or proposed skill is shown or measured in: another trial there would confound it."""
    return {situation for s in library.skills if s.status in {"proposed", "trial"} for situation in (s.situation, s.measured)}


def _cooling(target: tuple[str, str | None], library: Library, records: Sequence[Record],
             rejected: Sequence[Record], policy: Policy) -> bool:
    situation, signal = target
    if signal is None:
        marks = [s.changed_at for s in library.skills if s.status == "retired" and s.goal == "consolidate" and s.situation == situation]
        marks += [int(r.get("seen") or 0) for r in rejected if r.get("kind") == "consolidate" and r.get("situation") == situation
                  and r.get("reason") != "stale"]
    else:
        marks = [s.changed_at for s in library.skills if s.status == "retired" and s.target == target]
        # A stale rejection lost a race with another admission; it says nothing about the target.
        marks += [int(r.get("seen") or 0) for r in rejected if r.get("kind") != "consolidate" and r.get("reason") != "stale"
                  and (r.get("situation"), r.get("signal")) == target]
    if not marks:
        return False
    newest = max(marks)
    fresh = sum(int(r.get("seq", 0)) > newest and situation in situations(r) for r in records)
    return fresh < policy.cooldown


def _details(records: Sequence[Record], situation: str, signal: str | None) -> list[Record]:
    found = [d for r in reversed(records) for d in r.get("details", [])
             if d.get("situation") == situation and (signal is None or d.get("signal") == signal)]
    return found[:8]


def _contrast(runs: Sequence[Record], hits: Sequence[bool]) -> dict[str, Any]:
    # Numbers only: how much a hit costs in model calls, never trace prose.
    groups = {"clean": [r for r, h in zip(runs, hits, strict=True) if not h], "hit": [r for r, h in zip(runs, hits, strict=True) if h]}
    return {k: {"runs": len(v), "mean_llm_calls": round(sum(int(r.get("llm_calls", 0)) for r in v) / len(v), 3) if v else None}
            for k, v in groups.items()}


def gaps(library: Library, records: Sequence[Record], policy: Policy = DEFAULT,
         rejected: Sequence[Record] = ()) -> list[dict[str, Any]]:
    recent = list(records)[-policy.gap_window:]
    pending = {s.target for s in library.skills if s.status in {"proposed", "trial"}}
    trial = trial_situations(library)
    merging = {s.situation for s in library.skills if s.status == "proposed" and s.goal == "consolidate"}
    regimes: dict[str, list[Skill]] = {}
    for skill in library.skills:
        if skill.status == "active":
            for situation in {skill.situation, skill.measured}:
                regimes.setdefault(situation, []).append(skill)
    unlocked = [s for s in library.skills if s.status == "active" and not s.locked]
    active = {s.target: s for s in unlocked}

    def regime(situation: str) -> list[Record]:
        # Evidence from before the current active skills shown or measured here existed (or without them shown)
        # is a different regime: it would re-raise targets those skills already address.
        members = regimes.get(situation, [])
        return [r for r in recent if all(r.get("arms", {}).get(s.id) == "shown" for s in members)]

    targets = sorted({(str(c.get("situation")), s) for r in recent for c in r.get("calls", []) for s in c.get("signals", [])
                      if re.fullmatch(SIGNAL, s)})
    result: list[dict[str, Any]] = []
    for situation, signal in targets:
        target = (situation, signal)
        if target in pending or situation in trial or _cooling(target, library, records, rejected, policy):
            continue
        owner = active.get(target)
        runs = [r for r in regime(situation) if situation in situations(r)]
        hits = [hit(r, situation, signal) for r in runs]
        if sum(hits) >= policy.gap_min_runs and sum(hits) / len(runs) >= policy.gap_min_rate:
            result.append({"kind": "revise" if owner else "create", "situation": situation, "signal": signal,
                           "runs": len(runs), "hits": sum(hits), "rate": round(sum(hits) / len(runs), 4),
                           **({"skill": owner.id} if owner else {}), "contrast": _contrast(runs, hits),
                           "details": _details(recent, situation, signal)})
    # Members are listed per skill, not per target: active skills can share a target (after a lock, unlock or rollback).
    for situation in sorted({s.situation for s in unlocked} - trial - merging):
        members = sorted((s for s in unlocked if s.situation == situation), key=lambda s: (-float(s.evidence.get("p_better") or 0), s.id))
        if (len(members) > 3 or len(render(members, policy.max_bytes)[1]) < len(members)) and not _cooling((situation, None), library, records, rejected, policy):
            runs = [r for r in regime(situation) if situation in situations(r)]
            hits = [any(hit(r, *s.target) for s in members) for r in runs]
            result.append({"kind": "consolidate", "situation": situation, "signal": None, "runs": len(runs), "hits": 0,
                           "rate": 0.0, "skills": [s.id for s in members], "contrast": _contrast(runs, hits),
                           "details": _details(recent, situation, None)})
    # Equal counts: violations name the exact failure (and carry details), so they come before follow-on signals.
    return sorted(result, key=lambda g: (-g["hits"], SPECIFICITY.get(str(g["signal"]).split(":")[0], 3), g["situation"], g["signal"] or ""))

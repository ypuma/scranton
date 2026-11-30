"""A seeded long run of the whole skill lifecycle: thousands of synthesised runs drive the real library code.

The world below is ground truth the library cannot see: which situations occur, how often each signal hits, and the
hidden effect of every skill the scripted learner proposes. Arms come from runtime.pin, records go through
experience.append, decisions through assess.apply, cycles through learn.learn, and a scripted human switches modes,
approves, rejects, locks, disables and rolls back. Invariants are checked after every run and every cycle.
"""
import json
import random
import re
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from scranton_pipeline.config import SkillsConfig
from scranton_pipeline.errors import EngineError
from scranton_pipeline.skills import assess, experience, learn, runtime, store
from scranton_pipeline.skills.model import MAX_TRIAL, Library, SkillProposal, problems
from scranton_pipeline.tools.secrets import Redactor

SEED = 2
RUNS = 2000
CYCLE_EVERY = 5
# Up to two proposals per cycle, so a rare situation's gap is reached while others are open.
PROPOSALS = 2
# Base hit rate of every (situation, signal) the world produces; implement.start has six, implement.integration is rare.
TARGETS: dict[tuple[str, str], float] = {
    ("plan.start", "violation:unseen_target"): 0.45,
    ("plan.start", "next:plan.repair"): 0.35,
    ("plan.context", "next:plan.context"): 0.3,
    ("implement.start", "violation:unseen_target"): 0.4,
    ("implement.start", "violation:unsupported_claim"): 0.35,
    ("implement.start", "violation:stale_read"): 0.3,
    ("implement.start", "next:implement.context"): 0.55,
    ("implement.start", "next:implement.checks_failed"): 0.4,
    ("implement.start", "next:implement.edits_rejected"): 0.3,
    ("review.start", "violation:unsupported_finding"): 0.35,
    ("review.start", "next:review.repair"): 0.3,
    ("implement.integration", "next:implement.checks_failed"): 0.8,
}
# Situations that do not occur in every run (plan.start and implement.start always do).
RARE = "implement.integration"
OCCURS = {"plan.context": 0.85, "review.start": 0.8, "implement.integration": 0.1}
# Failure routes lower run success; violations and context rounds do not.
ROUTES = {"next:plan.repair", "next:implement.checks_failed", "next:implement.edits_rejected", "next:review.repair"}
BASE_SUCCESS = 0.9
ROUTE_COST = 0.04
HARM = 0.4
MULT = {"strong": 0.15, "weak": 0.65, "useless": 1.0, "worse": 1.8, "harmful": 1.0, "decaying": 0.15, "mover": 0.15}
KINDS = [("strong", 0.22), ("weak", 0.15), ("useless", 0.2), ("worse", 0.1), ("harmful", 0.1), ("decaying", 0.13), ("breaks", 0.1)]
CONTEXT_KINDS = [("mover", 0.4), ("strong", 0.2), ("weak", 0.1), ("useless", 0.15), ("worse", 0.05), ("harmful", 0.05),
                 ("decaying", 0.1), ("breaks", 0.05)]
# Human actions, by run index.
OBSERVE = range(400, 460)
PROPOSE = range(650, 780)
LOCK_AT, DISABLE_AT, ROLLBACK_AT = 900, 1000, 1150
OFF = range(1300, 1360)
MARKER = re.compile(r"Marker (\d+)\.")


@dataclass
class Effect:
    kind: str
    # (target, multiplier on its hit rate, run index from which the multiplier no longer applies)
    parts: list[tuple[tuple[str, str], float, int | None]]
    harm: float = 0.0
    mover: bool = False
    born: int = 0
    origin: str = "create"

    def vanish(self) -> int | None:
        return next((v for _, _, v in self.parts if v is not None), None)


@dataclass
class Run:
    hits: int
    succeeded: bool
    calls: int


def draw(rng: random.Random, table: list[tuple[str, float]]) -> str:
    x = rng.random() * sum(w for _, w in table)
    for kind, weight in table:
        x -= weight
        if x < 0:
            return kind
    return table[-1][0]


def world_run(seed: int, index: int, effects: list[Effect]) -> tuple[list[tuple[str, str, str, list[str]]], Run, str | None]:
    """One run of the world with the given effects shown; common random numbers across simulations."""
    rng = random.Random(f"{seed}:{index}")
    occurs = {"plan.start": True, "implement.start": True, **{s: rng.random() < p for s, p in OCCURS.items()}}
    draws = {target: rng.random() for target in TARGETS}
    success_draw = rng.random()
    mult: dict[tuple[str, str], float] = {}
    harm, mover = 0.0, False
    for effect in effects:
        for target, factor, vanish in effect.parts:
            if vanish is None or index < vanish:
                mult[target] = mult.get(target, 1.0) * factor
        harm += effect.harm
        mover = mover or effect.mover
    hit = {t: occurs[t[0]] and draws[t] < min(0.97, base * mult.get(t, 1.0)) for t, base in TARGETS.items()}
    calls: list[tuple[str, str, str, list[str]]] = []

    def violations(situation: str) -> list[str]:
        return [signal.split(":", 1)[1] for (s, signal), h in hit.items() if s == situation and h and signal.startswith("violation:")]
    calls.append(("planner", "plan.start", "plan:r0", violations("plan.start")))
    if hit[("plan.start", "next:plan.repair")]:
        calls.append(("planner", "plan.repair", "plan:r0", []))
    if occurs["plan.context"]:
        calls.append(("planner", "plan.context", "plan:r0", []))
        # The planner pays the round the implementer no longer asks for.
        for _ in range(hit[("plan.context", "next:plan.context")] + mover):
            calls.append(("planner", "plan.context", "plan:r0", []))
    calls.append(("implementer", "implement.start", "step:s1", violations("implement.start")))
    if hit[("implement.start", "next:implement.context")]:
        calls.append(("implementer", "implement.context", "step:s1", []))
    for step, follow in ((2, "implement.checks_failed"), (3, "implement.edits_rejected")):
        calls.append(("implementer", "implement.start", f"step:s{step}", []))
        if hit[("implement.start", f"next:{follow}")]:
            calls.append(("implementer", follow, f"step:s{step}", []))
    if occurs["implement.integration"]:
        calls.append(("implementer", "implement.integration", "final", []))
        if hit[("implement.integration", "next:implement.checks_failed")]:
            calls.append(("implementer", "implement.checks_failed", "final", []))
    if occurs["review.start"]:
        calls.append(("reviewer", "review.start", "review", violations("review.start")))
        if hit[("review.start", "next:review.repair")]:
            calls.append(("reviewer", "review.repair", "review", []))
    routes = sum(h for (_, signal), h in hit.items() if signal in ROUTES)
    succeeded = success_draw < max(0.05, BASE_SUCCESS - ROUTE_COST * routes - harm)
    return calls, Run(hits=sum(hit.values()), succeeded=succeeded, calls=len(calls)), None if succeeded else "checks_failed"


def record(run_id: str, calls: list[tuple[str, str, str, list[str]]], run: Run, failure: str | None,
           pinned: runtime.Pinned) -> dict[str, Any]:
    """The record experience.extract would make, with signals derived by its own call-signal code."""
    events: list[dict[str, Any]] = []
    for role, situation, scope, violations in calls:
        data = {"role": role, "lane": None}
        events.append({"type": "procedure", "data": {**data, "scope": scope, "situation": situation}})
        shown = [s.id for s in pinned.skills if s.situation == situation]
        events.append({"type": "skills", "data": {**data, "shown": shown}})
        if violations:
            events.append({"type": "grounding", "data": {**data, "violations": violations}})
    rows, _, _ = experience._calls(events, Redactor())
    for row in rows:
        row.pop("graded", None)
    if failure and rows:
        rows[-1]["signals"] = sorted({*rows[-1]["signals"], f"fail:{failure}"})
    return {"schema": 1, "run_id": run_id, "ts": "", "status": "succeeded" if run.succeeded else "failed", "failure": failure,
            "revision": pinned.revision, "arms": dict(pinned.arms), "mode": pinned.mode, "adjusted": 0.5, "violation_rate": 0.0,
            "llm_calls": run.calls, "tokens": 1000 * run.calls, "calls": rows, "details": [], "routes": {}, "nodes": {}}


class World:
    """Hidden effects of proposals, the scripted learner and the scripted regression gate."""

    def __init__(self, seed: int) -> None:
        self.seed = seed
        self.rng = random.Random(f"{seed}:learner")
        self.effects: dict[int, Effect] = {}
        self.ids: dict[str, int] = {}
        self.now = 0
        self.calls = Counter[str]()

    def marker(self, body: str) -> int | None:
        found = MARKER.search(body)
        return int(found.group(1)) if found else None

    def effect(self, skill: Any) -> Effect | None:
        if skill.id not in self.ids:
            number = self.marker(skill.body)
            if number is None:
                return None
            self.ids[skill.id] = number
        return self.effects.get(self.ids[skill.id])

    def new(self, target: tuple[str, str], shown: str, origin: str) -> int:
        table = CONTEXT_KINDS if target[1] == "next:implement.context" and shown == "plan.context" else KINDS
        kind = draw(self.rng, table)
        vanish = self.now + self.rng.randint(150, 350) if kind == "decaying" else None
        effect = Effect(kind, [(target, MULT.get(kind, 1.0), vanish)], harm=HARM if kind == "harmful" else 0.0,
                        mover=kind == "mover", born=self.now, origin=origin)
        number = len(self.effects) + 1
        self.effects[number] = effect
        return number

    def merged(self, members: list[Effect]) -> int:
        degraded = self.rng.random() < 0.25
        parts = [(t, 1 - (1 - m) * 0.3 if degraded else m, v) for e in members for t, m, v in e.parts]
        effect = Effect("merge_degraded" if degraded else "merge", parts, harm=sum(e.harm for e in members),
                        mover=any(e.mover for e in members), born=self.now, origin="merge")
        number = len(self.effects) + 1
        self.effects[number] = effect
        return number

    def propose(self, user: str) -> SkillProposal:
        prompt = json.loads(user)
        gap = prompt["gap"]
        kind, situation, signal = gap["kind"], gap["situation"], gap.get("signal")
        action = learn.ACTION[kind]
        self.calls[kind] += 1
        if kind != "consolidate" and str(signal).startswith("fail:"):
            return SkillProposal(action="none", rationale="A run failure is not one situation's habit.")
        memory = [m for m in prompt["memory"] if m.get("body")]
        supersedes = [gap["skill"]] if kind == "revise" else list(gap.get("skills", [])) if kind == "consolidate" else []
        if memory and self.rng.random() < 0.15:
            old = self.rng.choice(memory)
            return SkillProposal(action=action, supersedes=supersedes, title=old["title"], body=old["body"], rationale="Again.")
        shown = situation
        taken = {s["id"] for s in prompt["situations"] if s.get("taken")}
        if signal == "next:implement.context" and (self.rng.random() < 0.5 if "plan.context" in taken else self.rng.random() < 0.8):
            shown = "plan.context"
        if kind == "consolidate":
            bodies = {s["id"]: s["body"] for s in prompt["skills"]}
            members = [self.effects[n] for i in supersedes if (n := self.marker(bodies.get(i, ""))) in self.effects]
            number = self.merged(members)
        else:
            number = self.new((situation, str(signal)), shown, kind)
        title = f"{'Merged advice' if kind == 'consolidate' else 'Advice'} {number}"
        body = f"Handle {situation} carefully before answering; this is learned guidance number {number}. Marker {number}."
        return SkillProposal(action=action, situation=None if shown == situation else shown, supersedes=supersedes,
                             title=title, body=body, rationale="Measured gap.")

    def gate(self, current: Library, candidate: Library) -> tuple[bool, list[str]]:
        known = {s.id for s in current.skills}
        for skill in candidate.skills:
            if skill.id not in known:
                effect = self.effect(skill)
                if effect is not None and effect.kind == "breaks":
                    return False, ["Task core-1 no longer meets its expectation"]
        return True, []


@dataclass
class Sim:
    seed: int
    root: Path
    runs: int = RUNS
    learning: bool = True
    results: list[Run] = field(default_factory=list)
    journal_offset: int = 0
    statuses: dict[str, str] = field(default_factory=dict)
    revision: int = 0
    journal_revision: int = 0
    human: Counter[str] = field(default_factory=Counter)
    human_touched: set[str] = field(default_factory=set)
    shown_at: dict[str, list[int]] = field(default_factory=dict)
    findings: list[str] = field(default_factory=list)
    retired_at: dict[str, int] = field(default_factory=dict)
    active_at: dict[str, int] = field(default_factory=dict)
    changed: dict[str, int] = field(default_factory=dict)
    seen: dict[str, Any] = field(default_factory=dict)
    dropped: int = 0


def new_rows(sim: Sim) -> list[dict[str, Any]]:
    path = sim.root / "journal.jsonl"
    if not path.exists():
        return []
    with path.open("rb") as stream:
        stream.seek(sim.journal_offset)
        data = stream.read()
    end = data.rfind(b"\n") + 1
    sim.journal_offset += end
    return [json.loads(line) for line in data[:end].splitlines() if line.strip()]


ALLOWED = {"trial": {"admit", "approve", "rollback"}, "proposed": {"admit", "rollback"}, "active": {"promote", "rollback"},
           "retired": {"retire", "reject", "disable", "rollback"}}


def experience_lines(root: Path) -> list[bytes]:
    # Counted and read without parsing every record: the checks run thousands of times.
    path = root / "experience.jsonl"
    return path.read_bytes().splitlines() if path.exists() else []


def newest_seq(root: Path) -> int:
    lines = experience_lines(root)
    return int(json.loads(lines[-1])["seq"]) if lines else 0


def check(sim: Sim, where: str, run: int) -> Library:
    """Invariants after every run and every cycle; fails fast with the run number."""
    at = f"{where} at run {run}"
    library = store.load(sim.root)
    assert problems(library) == [], at
    trials = [s for s in library.skills if s.status == "trial"]
    assert len(trials) <= MAX_TRIAL, at
    assert len({s.situation for s in trials}) == len(trials) and len({s.target for s in trials}) == len(trials), at
    # Proposed skills hold their place: approving every one of them keeps the trial caps.
    held = [s for s in library.skills if s.status in {"proposed", "trial"}]
    assert len(held) <= MAX_TRIAL and len({s.situation for s in held}) == len(held) and len({s.target for s in held}) == len(held), \
        f"proposed skills do not hold their place {at}: {[(s.id, s.status, s.target) for s in held]}"
    lines = experience_lines(sim.root)
    assert len(lines) <= experience.KEEP_RECORDS, at
    newest = int(json.loads(lines[-1])["seq"]) if lines else 0
    for skill in trials:
        if not skill.locked:
            assert newest - skill.changed_at < assess.DEFAULT.max_trial_age, f"trial {skill.id} too old {at}"
    revisions = sorted(int(p.stem) for p in (sim.root / "revisions").glob("*.json"))
    assert len(revisions) <= store.KEEP_REVISIONS, at
    assert not revisions or revisions[-1] == library.revision, at
    assert library.revision >= sim.revision, f"revision went back {at}"
    journal = new_rows(sim)
    for row in journal:
        assert sim.journal_revision <= int(row["revision"]) <= library.revision, f"journal revision order {at}: {row}"
        sim.journal_revision = int(row["revision"])
    if library.revision > sim.revision:
        assert {r["revision"] for r in journal} >= set(range(sim.revision + 1, library.revision + 1)), \
            f"revision without journal row {at}"
    rolled = any(r["action"] == "rollback" for r in journal)
    if library.settings.mode == "observe":
        # Observe-period runs are no opportunities, so no look can change; only a trial's age can end it.
        decided = [r for r in journal if r["by"] == "assess" and r["action"] in {"promote", "retire"} and r.get("reason") != "too_rare"]
        assert not decided, f"decision during observe {at}: {decided}"
    for skill in library.skills:
        before = sim.statuses.get(skill.id)
        if before == skill.status:
            continue
        mine = [r for r in journal if r.get("skill") == skill.id]
        assert rolled or any(r["action"] in ALLOWED[skill.status] and r.get("from", before) == before for r in mine), \
            f"status change {before} -> {skill.status} of {skill.id} without a journal row {at}: {mine}"
        if skill.status == "active":
            sim.active_at.setdefault(skill.id, run)
        if skill.status == "retired":
            sim.retired_at[skill.id] = run
        sim.statuses[skill.id] = skill.status
    present = {s.id for s in library.skills}
    # A rollback removes skills admitted after the revision it restores; otherwise only the oldest retired are dropped.
    gone = {k for k, v in sim.statuses.items() if k not in present}
    assert rolled or all(sim.statuses[k] == "retired" for k in gone), f"a live skill disappeared {at}: {gone}"
    retired = [s for s in library.skills if s.status == "retired" and not s.locked]
    assert len(retired) <= store.KEEP_RETIRED, at
    if gone and retired and not rolled:
        assert min(s.changed_at for s in retired) >= max(sim.changed.get(k, 0) for k in gone), f"a newer retired skill was dropped {at}"
    sim.changed = {s.id: s.changed_at for s in library.skills}
    sim.seen.update((s.id, s) for s in library.skills)
    sim.dropped += 0 if rolled else len(gone)
    sim.statuses = {k: v for k, v in sim.statuses.items() if k in present}
    sim.revision = library.revision
    return library


def act(sim: Sim, run: int, rng: random.Random, library: Library) -> bool:
    """The scripted human; True when it changed something."""
    if run not in {OBSERVE.start, OBSERVE.stop, PROPOSE.start, PROPOSE.stop, OFF.start, OFF.stop, LOCK_AT, DISABLE_AT, ROLLBACK_AT} \
            and not (run in PROPOSE and any(s.status == "proposed" for s in library.skills)):
        return False
    mode = library.settings.mode
    if run == OBSERVE.start:
        store.configure(sim.root, "observe")
    elif run in {OBSERVE.stop, PROPOSE.stop, OFF.stop}:
        store.configure(sim.root, "auto")
    elif run == PROPOSE.start:
        store.configure(sim.root, "propose")
    elif run == OFF.start:
        store.configure(sim.root, "off")
    if run in PROPOSE or run == PROPOSE.stop:
        for skill in [s for s in library.skills if s.status == "proposed"]:
            # Proposals wait a while; at the end of the stretch every one is decided.
            if run != PROPOSE.stop and rng.random() < 0.9:
                continue
            approve = rng.random() < 0.6
            try:
                (store.approve if approve else store.reject)(sim.root, skill.id)
                sim.human["approve" if approve else "reject"] += 1
            except EngineError as exc:
                sim.findings.append(f"run {run}: {'approve' if approve else 'reject'} {skill.id} failed: {exc.detail or exc}")
                store.reject(sim.root, skill.id)
                sim.human["reject"] += 1
    if run == LOCK_AT:
        active = sorted((s for s in library.skills if s.status == "active"), key=lambda s: s.id)
        assert active, "nothing active to lock"
        store.lock(sim.root, active[0].id)
        sim.human_touched.add(active[0].id)
        sim.human["lock"] += 1
    if run == DISABLE_AT:
        live = sorted((s for s in library.skills if s.status in {"trial", "active"} and not s.locked), key=lambda s: (s.status, s.id))
        assert live, "nothing to disable"
        store.disable(sim.root, live[0].id)
        sim.human_touched.add(live[0].id)
        sim.human["disable"] += 1
    if run == ROLLBACK_AT:
        before = {s.id: s.status for s in store.load(sim.root).skills}
        rolled = store.rollback(sim.root)
        assert rolled.settings.mode == mode, "a rollback changed the mode"
        sim.human_touched |= {s.id for s in rolled.skills if before.get(s.id) != s.status} | (set(before) - {s.id for s in rolled.skills})
        sim.human["rollback"] += 1
    return True


def simulate(seed: int, root: Path, runs: int = RUNS, *, learning: bool = True) -> tuple[Sim, World]:
    sim = Sim(seed, root, runs, learning)
    world = World(seed)
    if not learning:
        for index in range(runs):
            sim.results.append(world_run(seed, index, [])[1])
        return sim, world
    cfg = SkillsConfig(enabled=True, library=str(root))
    store.configure(root, "auto")
    library = check(sim, "start", 0)
    human = random.Random(f"{seed}:human")
    for index in range(runs):
        world.now = index
        if act(sim, index, human, library):
            library = check(sim, "human", index)
        run_id = f"sim{seed:03d}r{index:05d}"
        pinned = runtime.pin(library, run_id, cfg)
        mode = library.settings.mode
        if pinned is None:
            assert mode == "off", index
            shown: list[Effect] = []
        else:
            if pinned.mode == "observe":
                assert set(pinned.arms.values()) <= {"control", "holdout"} and pinned.skills == [], f"shown in observe at run {index}"
            assert set(pinned.arms) == {s.id for s in library.skills if s.status in {"trial", "active"}}, index
            shown_skills = [library.get(s.id) for s in pinned.skills]
            shown = [e for s in shown_skills if s is not None and (e := world.effect(s)) is not None]
            # Arms are a function of the run id and the library revision alone.
            if index % 7 == 0:
                assert runtime.assign(store.snapshot(root, library.revision), run_id, cfg) == pinned.arms, f"arms unstable at run {index}"
        calls, outcome, failure = world_run(seed, index, shown)
        sim.results.append(outcome)
        seq = newest_seq(root)
        # The after-run hook: a run that ends while the library is off records nothing.
        if pinned is not None and json.loads((root / "library.json").read_bytes())["settings"]["mode"] != "off":
            row = record(run_id, calls, outcome, failure, pinned)
            assert experience.append(row, root)
            if index % 97 == 0:
                assert not experience.append(row, root), "a record was appended twice"
            assess.apply(root)
        else:
            assert newest_seq(root) == seq, f"recorded while off at run {index}"
        library = check(sim, "run", index)
        if (index + 1) % CYCLE_EVERY == 0:
            seq = newest_seq(root)
            result = learn.learn(root, propose=world.propose, gate=world.gate, max_proposals=PROPOSALS)
            if result["mode"] == "off":
                assert result["skipped"] == "mode off" and newest_seq(root) == seq, index
            library = check(sim, "cycle", index)
    return sim, world


@dataclass
class Report:
    transitions: Counter[str]
    table: dict[str, Counter[str]]
    metrics: dict[str, dict[str, float]]
    decay_lag: list[dict[str, Any]]
    skills: dict[str, dict[str, Any]]


def metrics(results: list[Run]) -> dict[str, float]:
    n = len(results)
    return {"hits": round(sum(r.hits for r in results) / n, 3), "success": round(sum(r.succeeded for r in results) / n, 3),
            "calls": round(sum(r.calls for r in results) / n, 3)}


def report(sim: Sim, world: World, baseline: Sim) -> Report:
    journal = store.journal(sim.root)
    transitions: Counter[str] = Counter()
    for row in journal:
        reason = str(row.get("reason", ""))
        if row["action"] in {"promote", "retire"}:
            transitions[f"{row['action']}:{'superseded_by:*' if reason.startswith('superseded_by:') else reason}"] += 1
        elif row["action"] == "reject_proposal":
            transitions[f"reject_proposal:{reason}"] += 1
        elif row["action"] in {"approve", "reject", "admit", "disable", "lock", "rollback"}:
            transitions[row["action"]] += 1
    # Every skill ever seen, including retired ones the library has dropped since.
    everything = list(sim.seen.values())
    final = {s.id for s in store.load(sim.root).skills}
    promoted_merges = {r["skill"] for r in journal if r["action"] == "promote" and r.get("reason") == "noninferior"}
    merges = {s.id for s in everything if s.goal == "consolidate"}
    transitions["merge_admitted"] = len(merges)
    transitions["merge_retired"] = sum(1 for s in everything if s.goal == "consolidate" and s.status == "retired"
                                       and s.id not in promoted_merges)
    transitions["dropped_retired"] = sim.dropped
    table: dict[str, Counter[str]] = {}
    skills: dict[str, dict[str, Any]] = {}
    lags: list[dict[str, Any]] = []
    for skill in everything:
        effect = world.effect(skill)
        if effect is None:
            continue
        ever = skill.id in sim.active_at
        if skill.id not in final and skill.status != "retired":
            # Removed by the rollback: it no longer exists in any state.
            skill = skill.model_copy(update={"status": "retired", "reason": "rolled_back"})
        if skill.status == "retired":
            outcome = "superseded" if skill.reason.startswith("superseded_by:") else skill.reason
        else:
            outcome = skill.status
        label = f"{effect.kind}/{effect.origin}"
        table.setdefault(label, Counter())[f"{'promoted' if ever else 'never'}->{outcome}"] += 1
        skills[skill.id] = {"kind": effect.kind, "harm": effect.harm > 0, "origin": effect.origin, "status": skill.status, "reason": skill.reason,
                            "ever_active": ever, "touched": skill.id in sim.human_touched, "locked": skill.locked,
                            "active_at": sim.active_at.get(skill.id), "retired_at": sim.retired_at.get(skill.id)}
        vanish = effect.vanish()
        # A locked skill is never retired automatically, so it has no retirement lag.
        if (effect.kind == "decaying" and vanish is not None and ever and sim.active_at[skill.id] < vanish < sim.runs
                and skill.id not in sim.human_touched):
            retired = sim.retired_at.get(skill.id)
            lags.append({"lag": None if retired is None else max(0, retired - vanish), "situation": skill.measured})
    tail = sim.runs - 500
    numbers = {"first500": metrics(sim.results[:500]), "last500": metrics(sim.results[tail:]),
               "off_first500": metrics(baseline.results[:500]), "off_last500": metrics(baseline.results[tail:])}
    return Report(transitions, table, numbers, lags, skills)


# Lower than store.KEEP_RETIRED, so that dropping retired skills happens during the run (and the library stays small).
KEEP_RETIRED = 30


def run_seed(seed: int, root: Path, runs: int = RUNS, keep_retired: int = KEEP_RETIRED) -> Report:
    kept, store.KEEP_RETIRED = store.KEEP_RETIRED, keep_retired
    try:
        sim, world = simulate(seed, root / f"seed{seed}", runs)
    finally:
        store.KEEP_RETIRED = kept
    baseline, _ = simulate(seed, root / f"off{seed}", runs, learning=False)
    out = report(sim, world, baseline)
    assert not sim.findings, sim.findings
    return out


REQUIRED = ["promote:better", "retire:no_measurable_effect", "retire:worse", "retire:harmful", "retire:decayed",
            "retire:superseded_by:*", "promote:noninferior", "retire:no_saving", "retire:too_rare", "approve", "reject"]
DECAY_BOUND = 600


def test_long_run_of_the_whole_lifecycle(tmp_path: Path) -> None:
    out = run_seed(SEED, tmp_path)
    print(json.dumps({"transitions": out.transitions, "table": out.table, "metrics": out.metrics, "decay_lag": out.decay_lag},
                     indent=1, sort_keys=True))
    verify(out)


def verify(out: Report) -> None:
    # 2. Every transition happened at least once.
    missing = [t for t in REQUIRED if not out.transitions[t]]
    assert not missing, (missing, out.transitions)
    assert out.transitions["merge_retired"] >= 1, out.transitions
    assert out.transitions["reject_proposal:library_caps"] + out.transitions["reject_proposal:duplicate"] >= 1, out.transitions
    # 3. Decisions against ground truth; skills a human disabled, locked, rejected or rolled back are left out.
    skills = list(out.skills.values())
    judged = [s for s in skills if not s["touched"] and s["reason"] not in {"rejected", "human"}]
    assert not [s for s in skills if s["harm"] and s["status"] == "active"], "a skill that breaks runs is active at the end"
    strong = [s for s in judged if s["kind"] == "strong" and s["origin"] == "create" and s["status"] in {"active", "retired"}]
    promoted = [s for s in strong if s["ever_active"]]
    # Documented: about 99% of strong and 70% of moderate effects are promoted; these lie in between (clean 0.95 against
    # 0.45 to 0.7), less the few percent closed as harmful by chance.
    assert len(strong) >= 8 and len(promoted) >= 0.6 * len(strong), strong
    kept = [s for s in promoted if s["status"] == "active" or s["reason"].startswith("superseded_by:")]
    assert len(kept) >= 0.8 * len(promoted), promoted
    useless = [s for s in judged if s["kind"] == "useless" and s["status"] in {"active", "retired"}]
    # Documented: about 13% of no-effect trials are promoted, most of them retired again by the hold-out check.
    assert len(useless) >= 8 and sum(s["status"] == "active" for s in useless) <= 0.2 * len(useless), useless
    # Once the effect is gone, the newest 60 opportunities must refill and the hold-out check must read P <= 0.1. In the
    # rare situation the kept records hold too few hold-out runs for any check (a documented limit), so it is not bounded.
    common = [d["lag"] for d in out.decay_lag if d["situation"] != RARE]
    assert common and all(lag is not None and lag <= DECAY_BOUND for lag in common), out.decay_lag
    # A mover saves the implementer's round and costs the planner one: more context rounds in all, so the rule promotes
    # it only by chance (4.5% of 400 seeded trials; one of 12 seeds of this run promoted one).
    movers = [s for s in skills if s["kind"] == "mover"]
    promoted_movers = [s for s in movers if s["ever_active"]]
    assert movers and len(promoted_movers) <= 1 and len(promoted_movers) <= 0.25 * len(movers), movers
    # 4. The loop pays off: against its own start and against the same world without learning (same random numbers).
    m = out.metrics
    assert m["last500"]["hits"] <= 0.5 * m["first500"]["hits"] and m["last500"]["hits"] <= 0.4 * m["off_last500"]["hits"], m
    assert m["last500"]["calls"] <= m["first500"]["calls"] - 0.5 and m["last500"]["calls"] <= m["off_last500"]["calls"] - 0.8, m
    assert m["last500"]["success"] >= m["first500"]["success"] + 0.02 and m["last500"]["success"] >= m["off_last500"]["success"] + 0.01, m

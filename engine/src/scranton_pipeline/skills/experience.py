"""Deterministic experience records from run traces; no model and no clock."""
import json
from collections import Counter
from collections.abc import Callable, Iterable, Iterator
from pathlib import Path
from typing import Any

from scranton_pipeline.observability import _append, _rows, iter_rows
from scranton_pipeline.public_records import redact_record
from scranton_pipeline.skills.store import locked, read
from scranton_pipeline.tools.fs import write_bytes_atomic
from scranton_pipeline.tools.secrets import Redactor

FAILURE_SITUATIONS = frozenset({"plan.repair", "plan.replan", "implement.repair", "implement.edits_rejected",
                                "implement.checks_failed", "implement.review_changes", "review.repair"})
KEEP_RECORDS = 500
KEEP_CALLS = 200
KEEP_DETAILS = 8


def _json(path: Path) -> dict[str, Any]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def _asked(data: dict[str, Any]) -> str:
    """What one context round asked for, as the learner reads it."""
    parts = []
    for item in data.get("asked") or []:
        if not isinstance(item, dict):
            continue
        kind, path = str(item.get("kind", "")), str(item.get("path", ""))
        if kind == "search":
            parts.append(f'search "{item.get("query", "")}"' + (f" in {path}" if path else ""))
        else:
            parts.append(f"{kind} {path}".strip())
    return "; ".join(parts)


def _reads(data: dict[str, Any]) -> list[str]:
    return [str(i.get("path", "")).replace("\\", "/").removeprefix("./") for i in data.get("asked") or []
            if isinstance(i, dict) and i.get("kind") == "read" and i.get("path")]


def _steps(run_dir: Path) -> dict[str, tuple[int, int]]:
    """Each plan step's position in its plan revision; revision IDs never repeat, so revisions do not collide."""
    positions: dict[str, tuple[int, int]] = {}
    for path in [*sorted((run_dir / "artifacts").glob("plan-r*.json")), run_dir / "artifacts" / "plan.json"]:
        steps = [s for s in _json(path).get("steps") or [] if isinstance(s, dict)]
        positions.update({str(s.get("id")): (n, len(steps)) for n, s in enumerate(steps, 1)})
    return positions


def _facts(scope: str, reads: list[str], at: int, planner: list[tuple[int, str]], steps: dict[str, tuple[int, int]]) -> str:
    """What the run itself says about an implementer context round: where in the plan, and was it read before."""
    facts = []
    if scope.startswith("step:") and scope[5:] in steps:
        facts.append("step {} of {}".format(*steps[scope[5:]]))
    if reads:
        seen = {path for position, path in planner if position < at}
        facts.append(f"planner had read {sum(path in seen for path in dict.fromkeys(reads))} of {len(dict.fromkeys(reads))}")
    return "; ".join(facts)


def _round(previous: dict[str, Any], call: dict[str, Any]) -> str | None:
    """The signal an avoidable context round puts on the call before it; the first planner round is structural."""
    if call["situation"] in FAILURE_SITUATIONS:
        return f"next:{call['situation']}"
    if call["situation"] == "implement.context" or call["situation"] == previous["situation"] == "plan.context":
        return f"next:{call['situation']}"
    return None


def _calls(events: Iterable[dict[str, Any]], redactor: Redactor, steps: dict[str, tuple[int, int]] | None = None,
           ) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    """Calls with their signals, the failure feedback behind each next:<failure> signal and what each context round asked."""
    calls: list[dict[str, Any]] = []
    open_calls: dict[tuple[str, str | None], dict[str, Any]] = {}
    feedback: list[tuple[int, str | None, str]] = []
    rounds: list[tuple[int, str | None, str]] = []
    reads: dict[int, list[str]] = {}
    # A context event carries no role: it fulfils the requests of the last call in its lane.
    last_role: dict[str | None, str] = {}
    planner: list[tuple[int, str]] = []
    for position, event in enumerate(events):
        data = event.get("data") or {}
        key = (str(data.get("role", "")), data.get("lane"))
        if event.get("type") == "procedure":
            call = {"role": key[0], "lane": key[1], "scope": data.get("scope", ""), "situation": data.get("situation", ""),
                    "signals": [], "shown": [], "at": position}
            calls.append(call)
            open_calls[key] = call
            last_role[key[1]] = key[0]
        elif event.get("type") == "feedback" and data.get("summary"):
            feedback.append((position, data.get("lane"), str(data["summary"])))
        elif event.get("type") == "context" and _asked(data):
            rounds.append((position, data.get("lane"), _asked(data)))
            reads[position] = _reads(data)
            if last_role.get(data.get("lane")) == "planner":
                planner.extend((position, path) for path in reads[position])
        elif event.get("type") in {"grounding", "skills"} and key in open_calls:
            call = open_calls[key]
            if event["type"] == "grounding":
                call["graded"] = True
                call["signals"].extend(f"violation:{kind}" for kind in data.get("violations", []))
            else:
                call["shown"] = list(data.get("shown", []))
    previous: dict[tuple[str, str | None], dict[str, Any]] = {}
    details: list[dict[str, Any]] = []
    asked: list[dict[str, Any]] = []
    for call in calls:
        key = (call["role"], call["lane"])
        signal = _round(previous[key], call) if key in previous else None
        if signal is not None:
            before = previous[key]
            before["signals"].append(signal)
            # Review feedback is emitted outside lanes, so a lane of None is the main graph's own feedback.
            source, target = (feedback, details) if call["situation"] in FAILURE_SITUATIONS else (rounds, asked)
            seen = [(at, text) for at, lane, text in source if lane == call["lane"] and before["at"] < at < call["at"]]
            if seen:
                at, text = seen[-1]
                facts = _facts(str(before["scope"]), reads[at], at, planner, steps or {}) if signal == "next:implement.context" else ""
                # The facts are never cut; the asked list gives way to them.
                suffix = f" [{facts}]" if facts else ""
                target.append({"situation": before["situation"], "signal": signal,
                               "detail": redactor.redact(text)[:300 - len(suffix)] + suffix})
        previous[key] = call
    for call in calls:
        call["signals"] = sorted(set(call["signals"]))
        del call["at"]
    return calls, details, asked


def _details(run_dir: Path, calls: list[dict[str, Any]], redactor: Redactor) -> list[dict[str, Any]]:
    # Pair trace rows with graded calls by (role, lane, scope) occurrence: lanes may interleave the two files.
    situations: dict[tuple[str, str | None, str, int], str] = {}
    seen: Counter[tuple[str, str | None, str]] = Counter()
    for call in (c for c in calls if c.pop("graded", False)):
        key = (call["role"], call["lane"], call["scope"])
        situations[(*key, seen[key])] = call["situation"]
        seen[key] += 1
    result: list[dict[str, Any]] = []
    counts: Counter[tuple[str, str | None, str]] = Counter()
    for row in _rows(run_dir / "grounding.jsonl"):
        if row.get("type") != "output":
            continue
        key = (str(row.get("role", "")), row.get("lane"), str(row.get("scope", "")))
        situation = situations.get((*key, counts[key]), "")
        counts[key] += 1
        for violation in row.get("violations", []):
            if len(result) < KEEP_DETAILS and situation:
                result.append({"situation": situation, "signal": f"violation:{violation.get('kind', '')}",
                               "detail": redactor.redact(str(violation.get("detail", "")))[:200]})
    return result


def _share(kinds: list[list[dict[str, Any]]], cap: int) -> list[dict[str, Any]]:
    """All kinds share the cap; none may crowd another out when several are plentiful (taken in turn)."""
    counts = [0] * len(kinds)
    while sum(counts) < cap and any(n < len(k) for n, k in zip(counts, kinds, strict=True)):
        for index, kind in enumerate(kinds):
            if counts[index] < len(kind) and sum(counts) < cap:
                counts[index] += 1
    return [d for n, kind in zip(counts, kinds, strict=True) for d in kind[:n]]


def extract(run_dir: Path) -> dict[str, Any] | None:
    from scranton_pipeline.agents.prompts import PROMPT_VERSION
    from scranton_pipeline.grounding import recompute_summary
    metadata = _json(run_dir / "run.json")
    state = _json(run_dir / "status.json")
    if not metadata.get("run_id") or state.get("status") not in {"succeeded", "failed"}:
        return None
    routes: Counter[str] = Counter()
    nodes: dict[str, dict[str, Any]] = {}

    def events() -> Iterator[dict[str, Any]]:
        # Count routes and node durations in the same pass that derives the
        # signals. Keep every event's original position for the feedback links.
        for event in iter_rows(run_dir / "events.jsonl"):
            data = event.get("data") or {}
            if event.get("type") == "route":
                routes[f"{data.get('from')}>{data.get('to')}:{data.get('reason')}"] += 1
            elif event.get("type") == "node_finished" and event.get("node"):
                node = nodes.setdefault(str(event["node"]), {"n": 0, "s": 0.0})
                node["n"] += 1
                node["s"] = round(node["s"] + float(data.get("duration_s") or 0), 3)
            yield event

    redactor = Redactor()
    calls, feedback, asked = _calls(events(), redactor, _steps(run_dir))
    failure = (state.get("failure") or {}).get("code") if state["status"] == "failed" else None
    if failure and calls:
        calls[-1]["signals"] = sorted({*calls[-1]["signals"], f"fail:{failure}"})
    config = _json(run_dir / "config.json").get("models", {})
    usage = _rows(run_dir / "usage.jsonl")
    summary = recompute_summary(run_dir)
    pinned = _json(run_dir / "artifacts" / "skills.json")
    details = _share([_details(run_dir, calls, redactor), feedback, asked], KEEP_DETAILS)
    record = {"schema": 1, "run_id": metadata["run_id"], "ts": metadata.get("created_at", ""), "status": state["status"],
              "failure": failure, "engine": metadata.get("engine_version"), "prompt": PROMPT_VERSION,
              "models": {r: f"{(config.get(r) or {}).get('provider', '')}:{(config.get(r) or {}).get('model', '')}"
                         for r in ("planner", "implementer", "reviewer")},
              "revision": (metadata.get("skills") or {}).get("revision"), "arms": pinned.get("arms", {}),
              # The library mode pinned for the run: observe-period arms are no trial assignment.
              **({"mode": pinned["mode"]} if pinned.get("mode") else {}),
              "adjusted": summary["adjusted"], "violation_rate": summary["violation_rate"],
              "llm_calls": len(usage), "tokens": sum(int(r.get("input_tokens", 0)) + int(r.get("output_tokens", 0)) for r in usage),
              "calls": calls[-KEEP_CALLS:], "details": details,
              "routes": dict(sorted(routes.items())), "nodes": dict(sorted(nodes.items()))}
    return dict(redact_record(record, redactor))


def ingest(run_dir: Path, library_dir: Path, *, reserve: Callable[[int], bool] | None = None) -> bool:
    record = extract(Path(run_dir))
    return record is not None and append(record, library_dir, reserve=reserve)


def append(record: dict[str, Any], library_dir: Path, *, reserve: Callable[[int], bool] | None = None) -> bool:
    """Add one extracted record under the library lock: deduplicated by run id, numbered by seq, pruned to the newest."""
    record = dict(record)
    with locked(library_dir) as root:
        # Extraction can outlive the setting used when this run started.
        if read(root).settings.mode == "off":
            return False
        path = root / "experience.jsonl"
        rows = _rows(path)
        # The same rows store.records returns, without reading the file twice.
        existing = [r for r in rows if r.get("schema") == 1]
        if any(r.get("run_id") == record["run_id"] for r in existing):
            return False
        record["seq"] = max((int(r.get("seq", 0)) for r in rows), default=0) + 1
        if reserve is not None and not reserve(record["seq"]):
            return False
        if len(existing) + 1 > KEEP_RECORDS:
            kept = [*existing, record][-KEEP_RECORDS:]
            write_bytes_atomic(path, b"".join((json.dumps(r, ensure_ascii=True, separators=(",", ":")) + "\n").encode() for r in kept))
        else:
            _append(path, record)
        return True

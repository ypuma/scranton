"""Compare request layouts on identical deterministic tool traces without sending model traffic."""
import json
import os
from itertools import pairwise
from pathlib import Path

from scranton_pipeline.agents.prompts import block, bounded
from scranton_pipeline.demo.fixture import config
from scranton_pipeline.grounding import context_id

CAP = 66000


def item(name, version, size):
    row = {"request": {"kind": "read", "path": name}, "ok": True, "truncated": False,
           "content": (f"# {name} revision {version}\n" + "pass\n" * size)[:size]}
    return {**row, "evidence_id": context_id(row)}


def turns(number, width, changed):
    entries = [item(f"{i}.py", 0, width) for i in range(number)]
    for turn in range(5):
        snapshot = entries[:number - max(0, 2 - turn)]
        if turn >= 3 and changed:
            index = 0 if changed == "first" else len(snapshot) - 1
            snapshot[index] = item(f"{index}.py", turn, width)
        feedback = None if turn < 3 else {"kind": "checks_failed", "message": f"Failed case {turn}", "details": ["error " * 200]}
        controls = {"feedback": feedback, "context_rounds_left": max(0, 2 - turn)}
        fixed = {"task": "Repair a conversion", "step": {"id": "fix", "description": "Use the existing API"},
                 "criteria": [{"id": "api", "text": "Preserve the API and pass conversion tests"}]}
        yield fixed, controls, snapshot


def envelope(user, system, current, required, known):
    data = (system + user).encode()
    present = sum(json.dumps(row) in user for row in current)
    stale = sum(key in user for key in known - {row["evidence_id"] for row in current})
    assert all(json.dumps(k) + ": " + json.dumps(v) in user for k, v in required.items())
    return data, len(current) - present, stale


def measure(number, width, changed):
    cfg = config(Path("fixture"))
    cfg = cfg.model_copy(update={"limits": cfg.limits.model_copy(update={"max_prompt_bytes": CAP})})
    variants = {"controls_first": [], "conversation": [], "append_delta": []}
    known, history = set(), ""
    for fixed, controls, entries in turns(number, width, changed):
        required = {**fixed, **controls}
        for mode, name in [(False, "controls_first"), (True, "conversation")]:
            prompt = bounded("implementer", required, entries, cfg.model_copy(update={"conversation": mode}))
            assert not prompt.incomplete
            variants[name].append(envelope(prompt.user, prompt.system, entries, required, known))
        # Favor append-only. Include only new evidence, with no assistant replies or message overhead.
        if not history:
            history = block("request", fixed)
        for row in entries:
            if row["evidence_id"] not in known:
                history += "\n" + block(str(row["request"]), row)
                known.add(row["evidence_id"])
        history += "\n" + block("turn", controls)
        variants["append_delta"].append(envelope(history, prompt.system, entries, required, known))
    return {key: metrics(values) for key, values in variants.items()}


def metrics(rows):
    # An upper bound on reusable bytes for adjacent calls, not token accounting or a price estimate.
    total = sum(len(data) for data, _, _ in rows)
    prefix = sum(len(os.path.commonprefix((a[0], b[0]))) for a, b in pairwise(rows))
    return {"bytes": total, "shared_prefix_bytes": prefix, "nonshared_bytes": total - prefix,
            "over_budget_calls": sum(len(data) > CAP for data, _, _ in rows),
            "missing_current_items": sum(missing for _, missing, _ in rows),
            "superseded_items": sum(stale for _, _, stale in rows)}


if __name__ == "__main__":
    print(json.dumps({f"{n}x{width}-{changed or 'read'}": measure(n, width, changed)
                      for n, width in ((4, 800), (5, 8000), (6, 8000))
                      for changed in ("", "first", "last")}, indent=2))

"""Conservative recognition of test identities in existing console logs.

A report can give useful names even if it is too ambiguous for baseline
tolerance. No parser can identify failures the runner did not print.
"""
import re
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass

# Strip presentation escapes, retaining all other text for identity. Bound
# expensive patterns independently of the global byte limit on log reads.
_SGR = re.compile(r"\x1b\[[\d;:?]*m")
_TIME = re.compile(r" \([0-9.]+m?s\)$")
_TAP = re.compile(r"not ok \d+ - (.+)")
_DIRECTIVE = re.compile(r"\s+#\s*(TODO\b|SKIP\b|time=)", re.IGNORECASE)
_LOCATION = re.compile(r"(.+):\d+:\d+$")
_GO_PACKAGE = re.compile(r"FAIL\s+(\S+)\s+(?:[0-9.]+s|\(cached\))$")
_COUNTS = re.compile(r"\b(\d+) (failed|errors?)\b")
_PY_SUMMARY = re.compile(r"^=*\s*\d+ [a-z]+.* in [0-9.]+s\b")
_MAX_LINE = 8192
_MAX_FAILURES = 10000


@dataclass(frozen=True, slots=True)
class Failure:
    runner: str
    name: str
    source: str
    line: int
    position: str = ""

    def key(self, ambiguous: set[str]) -> tuple[str, str, str]:
        origin = self.position if self.position and self.name in ambiguous else self.source
        return self.runner, self.name, origin


@dataclass(slots=True)
class Report:
    failed: list[Failure]
    reliable: bool
    passing: set[str]


def _pytest_name(value: str) -> str:
    # IDs may contain spaces and " - " inside a parameter.
    name, separator, _ = value.partition(" - ")
    if separator and name.count("[") > name.count("]"):
        end = value.find("] - ", len(name))
        name = value[:end + 1] if end >= 0 else value
    return name


def _located(runner: str, name: str, position: str, line: int) -> Failure:
    match = _LOCATION.fullmatch(position)
    return Failure(runner, name, match[1] if match else position, line, position)


def parse(text: str) -> Report:
    """Prefer detail sections over repeated headers. Only use reconciled reports at a gate."""
    spec: list[Failure] = []
    failed: list[Failure] = []
    passing: set[str] = set()
    totals: dict[str, int] = {}
    go: list[Failure] = []
    suite = target = position = ""
    summary = False
    reliable = True
    panic = cargo_stopped = False
    jest_suites: set[str] = set()
    tap: Failure | None = None

    for n, raw in enumerate(text.split("\n")):
        line = (_SGR.sub("", raw) if "\x1b" in raw else raw).strip()
        if not line:
            continue
        if len(line) > _MAX_LINE:
            if line.startswith(("✖", "not ok", "FAILED", "ERROR", "test ", "--- FAIL:", "●", "FAIL", "location:")):
                reliable = False
            continue
        if len(failed) + len(spec) + len(go) >= _MAX_FAILURES or len(passing) > 100000:
            return Report([], False, set())

        if line.startswith("panic: "):
            panic = True
        elif line.startswith("error: test failed, to rerun pass "):
            cargo_stopped = True
        elif line.startswith("error: ") and re.fullmatch(r"error: \d+ targets? failed:", line):
            cargo_stopped = False
        elif (line.startswith("!") and ("stopping after " in line or "Interrupted:" in line)
              or line.startswith(("ℹ Error: ", "# Error: ")) and "coverage does not meet threshold" in line
              or line.startswith("Jest: ") and "coverage threshold" in line and "not met" in line):
            reliable = False
        elif line.startswith(("ℹ fail ", "# fail ", "ℹ cancelled ", "# cancelled ")):
            marker, key, value = line.split(maxsplit=2)
            runner = "spec" if marker == "ℹ" else "tap"
            if not value.isascii() or not value.isdecimal() or len(value) > 9:
                reliable = False
            elif key == "cancelled":
                reliable &= value == "0"
            elif runner in totals:
                reliable = False
            else:
                totals[runner] = int(value)
        elif line == "✖ failing tests:":
            reliable &= not summary
            summary = True
        elif line.startswith("test at "):
            position = line[8:]
        elif line.startswith("✖ "):
            row = _located("spec", _TIME.sub("", line[2:]), position, n)
            (failed if summary else spec).append(row)
            position = ""
        elif line.startswith("✔ "):
            passing.add(_TIME.sub("", line[2:]))
        elif line.startswith("not ok "):
            tap = None
            if not (match := _TAP.fullmatch(line)):
                reliable = False
                continue
            name = match[1]
            if directive := _DIRECTIVE.search(name):
                if directive[1].lower() != "time=":
                    continue
                name = name[:directive.start()]
            tap = Failure("tap", name, "", n)
            failed.append(tap)
        elif line.startswith("ok "):
            tap = None
            if " - " in line:
                passing.add(line.partition(" - ")[2])
        elif tap and line in {"type: 'suite'", 'type: "suite"'}:
            # Node reports the failed suite again, outside its failed children.
            failed.pop()
            tap = None
        elif tap and line.startswith("location: "):
            failed[-1] = _located("tap", tap.name, line[10:].strip("'\""), tap.line)
            tap = None
        elif line.startswith(("FAILED ", "ERROR ")) and not line.startswith("ERROR  "):
            kind, _, value = line.partition(" ")
            name = _pytest_name(value)
            if ("::" in name or ".py" in name) and not name.endswith(("...", "…")):
                failed.append(Failure("pytest", name, kind, n))
            else:
                reliable = False
        elif line.startswith("test ") and line.endswith(" ... FAILED"):
            failed.append(Failure("cargo", line[5:-11], target, n))
        elif line.startswith(("Running ", "Doc-tests ")):
            target = line.partition(" (")[0]
        elif line.startswith("--- FAIL: "):
            go.append(Failure("go", line[10:].partition(" ")[0], "", n))
        elif line.startswith("FAIL") and (match := _GO_PACKAGE.fullmatch(line)):
            reliable &= bool(go)
            failed.extend(Failure("go", item.name, match[1], item.line) for item in go)
            go.clear()
        elif line.startswith("FAIL "):
            if line.endswith((" [build failed]", " [setup failed]")) or line.startswith("FAIL Required test coverage"):
                reliable = False
            suite = line[5:].partition(" (")[0]
            jest_suites.add(suite)
        elif line.startswith("● ") and line != "● Console":
            reliable &= line != "● Test suite failed to run"
            failed.append(Failure("jest", line[2:], suite, n))
        elif line.startswith(("Tests:", "test result:")) or ((line[0].isdigit() or line[0] == "=") and _PY_SUMMARY.match(line)):
            runner = "jest" if line.startswith("Tests:") else "cargo" if line.startswith("test result:") else "pytest"
            count = sum(int(k) for k, _ in _COUNTS.findall(line) if k.isascii() and len(k) <= 9)
            totals[runner] = totals.get(runner, 0) + count
        elif line.startswith(("Bail out!", "error: could not compile", "INTERNALERROR>", "FAIL\t", "FAIL: ",
                              "ERROR: ", "Fatal Python error:", "No tests found", "error: doctest failed")):
            reliable = False

    reliable &= not go and not cargo_stopped
    failed.extend(go)
    if not summary or "spec" not in totals:
        failed.extend(spec)
    counts = Counter(item.runner for item in failed)
    reliable &= not (panic and counts["go"])
    reliable &= all(runner in totals for runner in counts if runner not in {"go", "pytest"})
    reliable &= all(counts[runner] == total for runner, total in totals.items())
    reliable &= jest_suites <= {item.source for item in failed if item.runner == "jest"}
    reliable &= all(item.name and not any(mark in item.name or mark in item.source for mark in ("[REDACTED]", "\ufffd", "\x1b"))
                    for item in failed)
    return Report(failed, reliable, passing)


def compare(now: Report, before: Report, *,
            changed: Callable[[str], bool] | None = None) -> dict[str, list[str] | int] | None:
    if not (now.reliable and before.reliable and now.failed and before.failed):
        return None
    # Lines shift on ordinary edits. Keep positions only where a passing
    # sibling with the same title makes a same-file swap indistinguishable.
    ambiguous = now.passing | before.passing
    current = Counter(f.key(ambiguous) for f in now.failed)
    previous = Counter(f.key(ambiguous) for f in before.failed)
    if changed and any(f.name in ambiguous and (not f.position or changed(f.source))
                       for f in now.failed if f.runner in {"spec", "tap"}):
        return None
    diff: dict[str, list[str] | int] = {
        "new": sorted(name for _, name, _ in (current - previous).elements()),
        "fixed": sorted(name for _, name, _ in (previous - current).elements()),
        "still": (current & previous).total(),
    }
    # Keep the location of the first new failure, even when an older one
    # later in the log has the exact same name. Lines are one-based.
    if diff["new"]:
        for item in sorted(now.failed, key=lambda row: row.line):
            key = item.key(ambiguous)
            previous[key] -= 1
            if previous[key] < 0:
                diff["first_new_line"] = item.line + 1
                diff["detail_end_line"] = min((f.line for f in now.failed if f.line > item.line), default=item.line + 30)
                break
    return diff

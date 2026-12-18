"""Exercise real Node spec/TAP and pytest output against known failing-test masks.

Run from the checkout with the engine's test Python. With --extended, go, cargo
and jest are also required on PATH. The optional positional argument points
to an older engine/src to compare name-set and counting strategies. Samples
stay in disposable fixtures. Scores describe these reporters and tests only.
"""
import importlib.util
import itertools
import json
import os
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
import tracemalloc
from collections import Counter
from pathlib import Path

from scranton_pipeline.tools import checks
from scranton_pipeline.tools.runner_failures import compare, parse
from scranton_pipeline.tools.secrets import Redactor


def legacy(root):
    path = Path(root) / "scranton_pipeline/tools/checks.py"
    spec = importlib.util.spec_from_file_location("scranton_pipeline.tools._previous", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    def counting(text):
        names = Counter()
        for line in text.splitlines():
            for regex in module._FAILURE_LINES:
                if match := regex.match(line):
                    names[match[1].strip()] += 1
                    break
        return names
    return {"set": module.failing_tests, "counts": counting}


def sample(root, mode):
    if mode.startswith("pytest"):
        (root / "test_numbers.py").write_text(
            'import os, pytest\n'
            '@pytest.mark.parametrize("i", [0,1,2,3,4], ids=["add 0","add 1","x - a","x - c","unique"])\n'
            'def test_one(i): assert not int(os.environ["MASK"]) & (1 << i)\n'
        )
        command = [sys.executable, "-B", "-m", "pytest", "-q", "--tb=short", "-p", "no:cacheprovider", "test_numbers.py"]
        if mode == "pytest-stop":
            command.append("-x")
    elif mode in {"jest", "go", "cargo", "cargo-stop"}:
        # Distinct titles within a module, duplicated across modules.
        for group, items in (("a", [(0, "One"), (2, "Two")]), ("b", [(1, "One"), (3, "Two"), (4, "Three")])):
            if mode == "jest":
                (root / "package.json").write_text('{"private":true,"type":"commonjs","jest":{"transform":{}}}')
                body = "".join(f"test('{name}', () => {{console.log('example'); "
                               f"expect(+process.env.MASK & {1 << i}).toEqual(0);}});\n" for i, name in items)
                (root / f"{group}.test.cjs").write_text(body)
                command = ["jest", "--no-colors", "--runInBand"]
            elif mode == "go":
                (root / "go.mod").write_text("module fixture.local/m\n\ngo 1.24\n")
                folder = root / group
                folder.mkdir()
                body = 'package fixture\nimport ("testing";"os";"strconv")\n'
                body += "".join('func Test' + name + '(t *testing.T){m,_:=strconv.Atoi(os.Getenv("MASK"));'
                                f'if m&{1 << i} != 0 {{ t.Error("fixture") }} }}\n' for i, name in items)
                (folder / "math_test.go").write_text(body)
                command = ["go", "test", "-p=1", "-count=1", "./..."]
            else:
                (root / "Cargo.toml").write_text('[package]\nname = "fixture"\nedition = "2021"\n')
                (root / "tests").mkdir(exist_ok=True)
                body = "".join(f'#[test] fn {name.lower()}() {{ assert_eq!(0, '
                               f'std::env::var("MASK").unwrap().parse::<u32>().unwrap() & {1 << i}); }}\n'
                               for i, name in items)
                (root / f"tests/{group}.rs").write_text(body)
                command = ["cargo", "test", "--offline"]
                if mode == "cargo":
                    command.append("--no-fail-fast")
                command.extend(["--", "--test-threads=1"])
    else:
        preamble = ("const {test, it, describe} = require('node:test');\n"
                    "function check(i) { return () => { if (+process.env.MASK & 1 << i) throw Error('fixture'); }; }\n")
        # Same title across files, same title twice in a suite and a unique title.
        (root / "a.test.cjs").write_text(preamble + "test('pair', check(0));\n"
                                        "describe('group', () => {\n"
                                        "it('same', check(2));\nit('same', check(3));\n});\n")
        (root / "b.test.cjs").write_text(preamble + "test('pair', check(1));\ntest('unique', check(4));\n"
                                        "if (+process.env.MASK & 1) test.todo('unfinished', check(0));\n")
        command = ["node", "--test", "--test-concurrency=1", "--test-reporter=" + mode, "a.test.cjs", "b.test.cjs"]

    logs = root / "artifacts/logs"
    logs.mkdir(parents=True)
    corpus = {}
    for mask in range(1, 8 if mode.endswith("-stop") else 32):
        env = {**os.environ, "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1", "MASK": str(mask), "NO_COLOR": "1"}
        env.pop("FORCE_COLOR", None)
        child = subprocess.run(command, cwd=root, env=env, stdout=subprocess.PIPE,
                               stderr=subprocess.STDOUT, timeout=90)
        text = child.stdout.decode()
        assert child.returncode == (101 if mode.startswith("cargo") else 1), (command, child.returncode, text[:400])
        path = logs / f"{mask}.log"
        path.write_bytes(child.stdout)
        row = dict(id="fixture", status="failed", exit_code=child.returncode, log_path=str(path))
        corpus[mask] = (text, row)
    return corpus


def evaluate(root, mode, strategies):
    corpus = sample(root, mode)
    redactor = Redactor()
    scores = {}
    for label, fn in strategies.items():
        parsed = {mask: fn(text) for mask, (text, _) in corpus.items()}
        cases = list(itertools.product(corpus, repeat=2))
        accepted = missed = blocked = declined = 0
        examples = []
        for before, after in cases:
            expected = not mode.endswith("-stop") and (before & after) == after
            if label == "tagged":
                result = checks.compare_with_baseline(corpus[after][1], [corpus[before][1]], run_dir=root, redactor=redactor)
                assert result == compare(parsed[after], parsed[before])
                granted = result is not None and not result["new"]
                declined += result is None
            else:
                granted = bool(parsed[after] and parsed[before] and not (parsed[after] - parsed[before]))
                declined += not (parsed[after] and parsed[before])
            missed += granted and not expected
            blocked += not granted and expected
            accepted += granted
            if granted != expected and len(examples) < 3:
                examples.append([before, after])
        times = []
        for _ in range(15):
            for text, _ in corpus.values():
                start = time.perf_counter_ns()
                fn(text)
                times.append((time.perf_counter_ns() - start) / 1000)
        tracemalloc.start()
        for text, _ in corpus.values():
            fn(text)
        peak = tracemalloc.get_traced_memory()[1]
        tracemalloc.stop()
        scores[label] = dict(pairs=len(cases), granted=accepted, missed=missed, false_blocks=blocked,
                             declined=declined, examples=examples, median_us=round(statistics.median(times), 2),
                             p95_us=round(sorted(times)[int(.95 * len(times))], 2), peak_kib=round(peak / 1024, 2))
    return scores


def main():
    scratch = Path(".scratch/pipeline").resolve()
    scratch.mkdir(parents=True, exist_ok=True)
    args = [arg for arg in sys.argv[1:] if arg != "--extended"]
    strategies = legacy(args[0]) if args else {}
    strategies["tagged"] = parse
    assert shutil.which("node")
    versions = {"node": subprocess.check_output(["node", "--version"], text=True).strip(),
                "pytest": __import__("pytest").__version__, "python": sys.version.split()[0]}
    modes = ["spec", "tap", "pytest", "pytest-stop"]
    if "--extended" in sys.argv:
        modes.extend(["go", "cargo", "jest", "cargo-stop"])
        for command in (["go", "version"], ["cargo", "--version"], ["jest", "--version"]):
            versions[command[0]] = subprocess.check_output(command, text=True).strip()
    scores = {}
    with tempfile.TemporaryDirectory(dir=scratch) as root:
        for mode in modes:
            work = Path(root) / mode
            work.mkdir()
            scores[mode] = evaluate(work, mode, strategies)
    print(json.dumps({"versions": versions, "scores": scores}, indent=2))
    assert set(scores) == set(modes)
    for mode, score in scores.items():
        assert score["tagged"]["pairs"] == (49 if mode.endswith("-stop") else 961)
    assert all(not (s["tagged"]["missed"] or s["tagged"]["false_blocks"]) for s in scores.values())


if __name__ == "__main__":
    main()

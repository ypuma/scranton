"""Exercise in-flight, settled, cached and abandoned charges under real file locks."""
import json
from concurrent.futures import ThreadPoolExecutor
from threading import Event

import pytest

from scranton_pipeline import observability
from scranton_pipeline.errors import EngineError, SuspendRequested
from scranton_pipeline.observability import EventLog, UsageLedger
from scranton_pipeline.tools.secrets import Redactor


def reserve(ledger, *, tokens=1000, limit=1000, check=None):
    return ledger.reserve(role="implementer", model="fixture", scope="step:a",
                          input_tokens=tokens - 1, output_tokens=1, max_calls=20,
                          max_tokens=limit, check_wait=check)


def finish(ledger, slot, *, tokens, cached=0):
    ledger.finish(slot, input_tokens=tokens, output_tokens=0, cached_input_tokens=cached,
                  ok=True, duration_s=0.1)


@pytest.mark.parametrize("charge,admit", [(1000, False), (50, True)])
def test_parallel_estimate_waits_for_real_charge(tmp_path, charge, admit):
    ledger = UsageLedger(tmp_path / "usage.jsonl")
    first = reserve(ledger)
    waiting = Event()
    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(reserve, ledger, tokens=50, check=waiting.set)
        try:
            assert waiting.wait(2)
            assert not future.done()
            assert ledger.totals().calls == 1
        finally:
            finish(ledger, first[0], tokens=1000, cached=1000 - charge)
        if admit:
            assert future.result(timeout=2) == (1, 1, 1)
        else:
            with pytest.raises(EngineError) as err:
                future.result(timeout=2)
            assert err.value.code == "llm_budget_exhausted"
            assert "1000" in err.value.message and "token" in err.value.message.lower()


def test_low_pressure_lanes_stay_concurrent_and_a_single_crossing_call_is_serial(tmp_path):
    ledger = UsageLedger(tmp_path / "usage.jsonl")
    waiting = Event()
    first = reserve(ledger, tokens=600)
    second = reserve(ledger, tokens=400, check=lambda: pytest.fail("unnecessary wait"))
    assert first[0] == 0 and second[0] == 1
    finish(ledger, first[0], tokens=590)
    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(reserve, ledger, tokens=20, check=waiting.set)
        try:
            assert waiting.wait(2) and not future.done()
        finally:
            finish(ledger, second[0], tokens=400)
        third = future.result(timeout=2)
        assert third == (2, 2, 2)
        finish(ledger, third[0], tokens=12)
    with pytest.raises(EngineError, match="1002"):
        reserve(ledger, tokens=1)


def test_wait_is_interruptible_and_a_crash_reservation_never_blocks(tmp_path):
    path = tmp_path / "usage.jsonl"
    old = UsageLedger(path)
    reserve(old)

    def interrupted():
        raise SuspendRequested()

    with pytest.raises(SuspendRequested):
        reserve(old, tokens=1, check=interrupted)
    new = UsageLedger(path)
    with pytest.raises(EngineError) as err:
        reserve(new, tokens=1, check=lambda: pytest.fail("waiting on a dead process"))
    assert err.value.code == "llm_budget_exhausted" and new.totals().calls == 1


def test_events_do_not_parse_the_entire_run_on_every_append(tmp_path, monkeypatch):
    path = tmp_path / "events.jsonl"
    reads = []
    original = observability._rows

    def track(file):
        reads.append(file)
        return original(file)

    monkeypatch.setattr(observability, "_rows", track)
    writer = EventLog(path, "writer01", Redactor())
    for i in range(100):
        assert writer.emit("step", iteration=i) == i + 1
    assert len(reads) <= 1
    with path.open("ab") as stream:
        stream.write(b'{"seq": 999,')
    assert writer.emit("resumed") == 101
    assert EventLog(path, "writer01", Redactor()).emit("foreign") == 102
    assert writer.emit("resumed") == 103
    assert [row["seq"] for row in original(path)] == list(range(1, 104))
    other = tmp_path / "replaced"
    other.write_text(json.dumps({"seq": 125}) + "\n")
    other.replace(path)
    assert writer.emit("restored") == 126

def test_ledger_reads_are_reused_without_sharing_mutable_snapshots(tmp_path, monkeypatch):
    path = tmp_path / "usage.jsonl"
    original = observability._rows
    reads = []

    def track(file):
        reads.append(file)
        return original(file)

    monkeypatch.setattr(observability, "_rows", track)
    ledger = UsageLedger(path)
    for i in range(10):
        slot, cursor, local = reserve(ledger, tokens=50)
        assert i == slot == cursor == local
        snap = ledger.snapshot()
        snap[-1]["input_tokens"] = 1001
        assert ledger.snapshot()[-1]["input_tokens"] == 49
        finish(ledger, slot, tokens=50, cached=40)
        assert ledger.calls_for("implementer") == i + 1
        assert ledger.totals().calls == i + 1
    assert len(reads) <= 1
    another = UsageLedger(path)
    other, _, _ = reserve(another, tokens=100)
    assert ledger.snapshot()[-1]["reserved"]
    finish(another, other, tokens=5)
    assert not ledger.snapshot()[-1]["reserved"]
    assert ledger.totals().input_tokens == 505
    assert original(path) == ledger.snapshot()


def test_failed_settlement_never_replaces_the_committed_reservation_in_memory(tmp_path, monkeypatch):
    path = tmp_path / "usage.jsonl"
    ledger = UsageLedger(path)
    slot, _, _ = reserve(ledger)

    def fail(*args):
        raise OSError("could not write")

    monkeypatch.setattr(observability, "write_bytes_atomic", fail)
    with pytest.raises(OSError):
        finish(ledger, slot, tokens=4)
    assert ledger.snapshot() == UsageLedger(path).snapshot()
    assert ledger.snapshot()[0]["reserved"]
    with pytest.raises(EngineError, match="budget exhausted"):
        reserve(ledger)


def test_late_result_does_not_replace_an_already_committed_call(tmp_path):
    path = tmp_path / "usage.jsonl"
    ledger = UsageLedger(path)
    slot, _, _ = reserve(ledger)
    finish(ledger, slot, tokens=75)
    saved = path.read_bytes()
    with pytest.raises(EngineError) as err:
        finish(ledger, slot, tokens=1)
    assert err.value.code == "usage_reservation_changed"
    assert path.read_bytes() == saved


def test_new_log_owner_recovers_valid_sequences_around_damaged_rows_without_loading_the_file(tmp_path, monkeypatch):
    path = tmp_path / "events.jsonl"
    path.write_bytes(b'{"seq":5}\n{"seq":"damaged"}\n{}\n{"seq":8}\n{"seq":7}\n{')

    def no_bulk_reads(*args):
        pytest.fail("the recovery path must not read the file into a single bytes object")

    monkeypatch.setattr(type(path), "read_bytes", no_bulk_reads)
    assert EventLog(path, "writer01", Redactor()).emit("resumed") == 9

@pytest.mark.parametrize("operation", ["snapshot", "totals", "calls_for"])
def test_a_settled_charge_and_its_reservation_change_together(tmp_path, monkeypatch, operation):
    # Pause the writer *after* releasing its OS file lock. A simultaneous
    # read must never classify our own completed write as external damage.
    import threading
    from contextlib import contextmanager

    ledger = UsageLedger(tmp_path / "usage.jsonl")
    slot, _, _ = reserve(ledger)
    original = observability.file_lock
    pause, read_started, reading, release = Event(), Event(), Event(), Event()
    writer = None

    @contextmanager
    def lock(path):
        with original(path):
            if threading.get_ident() != writer:
                reading.set()
            yield
        if threading.get_ident() == writer:
            pause.set()
            assert release.wait(3)

    def settle():
        nonlocal writer
        writer = threading.get_ident()
        finish(ledger, slot, tokens=17)

    def read():
        read_started.set()
        if operation == "snapshot":
            return ledger.snapshot()[0]["input_tokens"]
        if operation == "totals":
            return ledger.totals().input_tokens
        return ledger.calls_for("implementer")

    monkeypatch.setattr(observability, "file_lock", lock)
    with ThreadPoolExecutor(max_workers=2) as pool:
        future = pool.submit(settle)
        try:
            assert pause.wait(2)
            result = pool.submit(read)
            assert read_started.wait(2)
            if reading.wait(0.1):
                result.result(timeout=1)
        finally:
            release.set()
        future.result(timeout=2)
        assert result.result(timeout=2) == (1 if operation == "calls_for" else 17)

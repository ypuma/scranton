"""Boundary behavior of the model-facing read tools, independent of any provider."""
import hashlib
import io
from pathlib import Path

import pytest

from scranton_pipeline.config import DEFAULT_PROTECTED, DEFAULT_WRITE_PROTECTED, Limits
from scranton_pipeline.grounding import context_id
from scranton_pipeline.models import ContextRequest
from scranton_pipeline.tools.context import fulfil
from scranton_pipeline.tools.fs import PathPolicy
from scranton_pipeline.tools.secrets import Redactor


def collect(root, request, *, extra=(), **limits):
    policy = PathPolicy(root, DEFAULT_PROTECTED, DEFAULT_WRITE_PROTECTED)
    inventory = [p.name for p in root.iterdir()] + list(extra)
    result, = fulfil([ContextRequest(**request)], workspace=root, policy=policy,
                     files=inventory, limits=Limits(**limits), redactor=Redactor())
    assert len(result.content.encode()) <= Limits(**limits).max_context_item_bytes
    assert context_id(result.model_dump(mode="json")) == result.evidence_id
    return result


@pytest.mark.parametrize("later", ["", "other", "next hit"])
def test_match_cap_at_end_of_a_file_is_not_proof_of_completeness(tmp_path, later):
    (tmp_path / "a").write_text("hit\n" * 100)
    if later:
        (tmp_path / "b").write_text(later)
    result = collect(tmp_path, {"kind": "search", "query": "hit"})
    assert result.ok and len(result.content.splitlines()) == 100
    assert result.content.splitlines()[-1] == "a:100: hit"
    assert result.truncated == ("hit" in later)
    if result.truncated:
        assert "100" in result.note and "match" in result.note.lower()


def test_filtered_search_never_opens_protected_files_and_discloses_read_gaps(tmp_path):
    (tmp_path / ".env").write_text("hidden")
    (tmp_path / "a").write_bytes(b"bad\0data")
    (tmp_path / "b").write_text("normal")
    result = collect(tmp_path, {"kind": "search", "query": "hidden"}, extra=["gone"])
    assert result.truncated and result.ok and not result.content
    assert "2" in result.note and "skipped" in result.note.lower()
    assert ".env" not in result.note and "hidden" not in result.note
    narrowed = collect(tmp_path, {"kind": "search", "path": "b", "query": "normal"}, extra=["gone"])
    assert narrowed.ok and not narrowed.truncated and narrowed.content == "b:1: normal"


def test_empty_search_is_actionable(tmp_path):
    (tmp_path / "a").write_text("a\nb\n")
    item = collect(tmp_path, {"kind": "search"})
    assert not item.ok and "query" in item.note.lower() and not item.content


def test_search_stops_on_byte_pressure_instead_of_materializing_the_rest(tmp_path, monkeypatch):
    for n in range(10):
        (tmp_path / str(n)).write_text("hit " + "🙂" * 5000)
    opened = []
    original = Path.open

    def track(path, *args, **kwargs):
        if path.parent == tmp_path:
            opened.append(path.name)
        return original(path, *args, **kwargs)

    monkeypatch.setattr(Path, "open", track)
    result = collect(tmp_path, {"kind": "search", "query": "hit"}, max_context_item_bytes=21)
    assert result.truncated and result.content.startswith("0:1: hit")
    assert result.content.endswith("🙂") and "bytes" in result.note.lower()
    assert opened == ["0"]


def test_range_bounds_and_progress_past_a_unicode_cut(tmp_path):
    payload = "one\r\ntwo\r\nthree🙂\r\nfour".encode()
    (tmp_path / "a").write_bytes(payload)
    req = {"kind": "read", "path": "a"}
    first = collect(tmp_path, req, max_context_item_bytes=17)
    assert first.truncated and first.content == "one\r\ntwo\r\nthree"
    assert "line 3" in first.note and "4 lines" in first.note and "start_line=3" in first.note
    assert first.sha256 == hashlib.sha256(payload).hexdigest()
    more = collect(tmp_path, {**req, "start_line": 3})
    assert more.ok and not more.truncated and more.content == "three🙂\r\nfour"
    assert more.evidence_id != first.evidence_id and more.sha256 == first.sha256
    assert "3-4" in more.note and "4 lines" in more.note
    past = collect(tmp_path, {**req, "start_line": 5})
    assert not past.ok and not past.content and "4 lines" in past.note


def test_resume_at_line_boundary_and_saturated_first_line(tmp_path):
    (tmp_path / "a").write_text("one\nsecond\n")
    req = {"kind": "read", "path": "a"}
    assert "start_line=2" in collect(tmp_path, req, max_context_item_bytes=4).note
    tiny = collect(tmp_path, req, max_context_item_bytes=2)
    assert "partial" in tiny.note.lower() and "start_line=1" not in tiny.note
    assert "4 lines" not in collect(tmp_path, req, max_file_bytes=3).note


def test_empty_file_is_a_real_read_but_a_zero_character_prefix_is_not(tmp_path):
    (tmp_path / "a").write_bytes(b"")
    req = {"kind": "read", "path": "a"}
    empty = collect(tmp_path, req)
    assert empty.ok and not empty.truncated and not empty.content and empty.sha256
    (tmp_path / "a").write_text("🙂", encoding="utf-8")
    tiny = collect(tmp_path, req, max_context_item_bytes=1)
    assert not tiny.ok and tiny.truncated and not tiny.content


def test_ranges_and_search_do_not_reveal_multiline_redactions(tmp_path):
    (tmp_path / "a").write_text("top\n-----BEGIN PRIVATE KEY-----\nexample-line\n-----END PRIVATE KEY-----\nend\n")
    for item in (collect(tmp_path, {"kind": "read", "path": "a", "start_line": 3, "end_line": 3}),
                 collect(tmp_path, {"kind": "search", "query": "example"})):
        assert "example-line" not in item.content
    tail = collect(tmp_path, {"kind": "read", "path": "a", "start_line": 5})
    assert tail.content == "end\n"


def test_sha_is_of_the_bytes_returned_even_when_path_changes_during_read(tmp_path, monkeypatch):
    path = tmp_path / "a"
    path.write_text("before")
    original = Path.open
    reads = []

    def replace_after_open(target, mode="r", *args, **kwargs):
        handle = original(target, mode, *args, **kwargs)
        if target == path and "r" in mode and not reads:
            reads.append(target)
            with handle:
                snapshot = handle.read()
            path.write_text("after")
            return io.BytesIO(snapshot)
        return handle

    monkeypatch.setattr(Path, "open", replace_after_open)
    item = collect(tmp_path, {"kind": "read", "path": "a"})
    assert item.content == "before" and item.sha256 == hashlib.sha256(b"before").hexdigest()
    assert collect(tmp_path, {"kind": "read", "path": "a"}).content == "after"


def test_multiline_search_prompts_for_a_literal_single_line(tmp_path):
    (tmp_path / "a").write_text("first\nnext")
    item = collect(tmp_path, {"kind": "search", "query": "first\nnext"})
    assert not item.ok and "single line" in item.note


def test_long_line_includes_matching_window_and_preserves_room_for_other_hits(tmp_path):
    (tmp_path / "a").write_text("z" * 200000 + " password=hidden value-here " + "x" * 10000)
    (tmp_path / "b").write_text("another value-here")
    item = collect(tmp_path, {"kind": "search", "query": "value-here"}, max_context_item_bytes=2048)
    assert item.content.count("value-here") == 2 and "hidden" not in item.content
    assert item.truncated and "window" in item.note and "b:1:" in item.content

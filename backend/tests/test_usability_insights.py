"""Insights and recommendations, and the public findings report.

No database, like the other usability tests: fakes hand back the rows the
code asks for.
"""
import inspect
from datetime import datetime
from uuid import uuid4

import pytest
from fastapi import HTTPException

from app.studio.usability import insights as mod
from app.studio.usability.content import rank_insights
from app.studio.usability.models import Insight, Study
from app.studio.usability.schemas import InsightWrite


def _study(**kw) -> Study:
    return Study(id=uuid4(), account_id=uuid4(), name="Pilot", content={"tasks": [{"id": "t1", "title": "Sign up"}]}, **kw)


def _data(p1, p2):
    return {
        "research_questions": ["Can people sign up?"],
        "tasks": [{"id": "t1", "title": "Sign up"}],
        "participants": [
            {"id": p1, "code": "P1", "role": "Nurse", "company": "Acme", "completed": True, "session_notes": ""},
            {"id": p2, "code": "P2", "role": "", "company": "", "completed": False, "session_notes": ""},
        ],
        "observations": [],
        "metrics": [
            {"task_id": "t1", "success": {"mean": 0.5, "count": 2}, "time_seconds": {"mean": 61.0}, "rating": {"mean": 7.0}}
        ],
    }


def _row(**kw) -> Insight:
    base = {"id": uuid4(), "title": "T", "quotes": [], "screenshots": [], "created_at": datetime(2026, 12, 1)}
    return Insight(**{**base, **kw})


def test_the_report_names_participants_by_code_only_and_keeps_media_as_keys(monkeypatch):
    monkeypatch.setattr(mod, "_media_url", lambda *a: "signed")
    p1, p2 = uuid4(), uuid4()
    row = _row(title="Labels confuse", severity="high", recommendation="Rename them",
               quotes=[{"text": "Hmm", "participant_id": str(p1)}, {"text": "Odd", "participant_id": None}],
               clip_key="k/clip.mp4", clip_name="clip.mp4", clip_type="video/mp4",
               screenshots=[{"id": "s1", "key": "k/s.png", "name": "s.png", "type": "image/png", "size": 9}])
    report = mod._build_report(_study(), _data(p1, p2), [row])
    text = str(report)
    assert "Acme" not in text and "Nurse" not in text and str(p1) not in text and "signed" not in text
    [item] = report["insights"]
    assert item["quotes"] == [{"text": "Hmm", "code": "P1"}, {"text": "Odd", "code": ""}]
    assert item["clip"] == {"key": "k/clip.mp4", "name": "clip.mp4", "type": "video/mp4"}
    assert item["screenshots"] == [{"key": "k/s.png", "name": "s.png", "type": "image/png"}]
    assert "observations" not in item and "reach" not in item
    assert report["participants"] == 2 and report["completed"] == 1
    assert report["tasks"][0]["title"] == "Task 1: Sign up"
    assert mod._report_keys(report) == {"k/clip.mp4", "k/s.png"}


def test_the_report_is_rebuilt_the_same_so_staleness_is_a_plain_comparison(monkeypatch):
    monkeypatch.setattr(mod, "_media_url", lambda *a: "https://signed/" + str(uuid4()))  # differs every call
    p1, p2 = uuid4(), uuid4()
    rows = [_row(severity="low"), _row(severity="high", clip_key="k", clip_name="c.mp4", clip_type="video/mp4")]
    assert mod._build_report(_study(), _data(p1, p2), rows) == mod._build_report(_study(), _data(p1, p2), rows)


def test_insights_rank_by_severity_then_age_with_unrated_last():
    def i(name, severity, day):
        return {"title": name, "severity": severity, "created_at": datetime(2026, 12, day)}

    ranked = rank_insights([i("unrated", "", 1), i("medium", "medium", 2), i("high, newer", "high", 5),
                            i("high, older", "high", 4), i("low", "low", 3)])
    assert [x["title"] for x in ranked] == ["high, older", "high, newer", "medium", "low", "unrated"]


class _Rows:
    def __init__(self, rows):
        self._rows = rows

    def scalars(self):
        return iter(self._rows)

    def scalar_one_or_none(self):
        return self._rows[0] if self._rows else None


class _Db:
    def __init__(self, rows):
        self.rows = rows

    async def execute(self, _query):
        return _Rows(self.rows)

    async def commit(self):
        pass


async def test_a_quote_may_only_name_this_studys_participants_and_blank_ones_are_dropped(monkeypatch):
    study = _study()
    p1 = uuid4()

    async def people(_db, _study):
        return [type("P", (), {"id": p1})()]

    monkeypatch.setattr(mod, "_participants", people)
    insight = _row()
    with pytest.raises(HTTPException):
        await mod._apply(_Db([]), study, insight, InsightWrite(quotes=[{"text": "x", "participant_id": str(uuid4())}]))
    await mod._apply(
        _Db([]), study, insight,
        InsightWrite(quotes=[{"text": "  Said it  ", "participant_id": str(p1)}, {"text": " "}, {"text": "Anon"}]),
    )
    assert insight.quotes == [{"text": "Said it", "participant_id": str(p1)}, {"text": "Anon", "participant_id": None}]


def test_severity_is_one_of_three_or_none_and_observations_are_no_longer_taken():
    assert InsightWrite(severity="high").severity == "high"
    assert InsightWrite(severity="").severity == ""
    with pytest.raises(ValueError):
        InsightWrite(severity="urgent")
    assert "observation_ids" not in InsightWrite.model_fields


def test_media_kinds_check_type_and_first_bytes():
    assert mod.CLIP.resolve("a.mp4", "video/mp4; codecs=avc1") == "video/mp4"
    assert mod.CLIP.resolve("a.mov", "") == "video/quicktime"
    with pytest.raises(HTTPException) as caught:
        mod.CLIP.resolve("a.html", "text/html")
    assert caught.value.status_code == 415
    assert mod.CLIP.looks_right("video/mp4", b"\x00\x00\x00\x18ftypmp42")
    assert mod.CLIP.looks_right("video/webm", b"\x1a\x45\xdf\xa3....")
    assert not mod.CLIP.looks_right("video/mp4", b"<html><body>")

    assert mod.SCREENSHOT.resolve("shot.png", "image/png") == "image/png"
    with pytest.raises(HTTPException):
        mod.SCREENSHOT.resolve("shot.svg", "image/svg+xml")  # an SVG can carry script
    assert mod.SCREENSHOT.looks_right("image/png", b"\x89PNG\r\n\x1a\n")
    assert mod.SCREENSHOT.looks_right("image/webp", b"RIFF\x00\x00\x00\x00WEBPVP8 ")
    assert not mod.SCREENSHOT.looks_right("image/png", b"<svg onload=")


def test_confirming_media_only_accepts_this_insights_own_upload_key():
    source = inspect.getsource(mod._verify)
    assert "payload.key.startswith(_prefix(insight))" in source and '".." in payload.key' in source
    for route in (mod.confirm_usability_clip, mod.confirm_usability_screenshot):
        assert "await _verify(insight," in inspect.getsource(route)


async def test_media_the_published_report_still_shows_is_kept(monkeypatch):
    deleted = []

    async def delete(key):
        deleted.append(key)

    async def rows(_db, _study):
        return [_row(clip_key="clip-in-use", screenshots=[{"id": "s", "key": "shot-in-use", "name": "s", "type": "image/png"}])]

    monkeypatch.setattr(mod.storage, "delete_object", delete)
    monkeypatch.setattr(mod, "_rows", rows)
    monkeypatch.setattr(mod, "get_settings", lambda: type("S", (), {"documents_bucket": "b"})())
    study = _study(report={"insights": [{"clip": None, "screenshots": [{"key": "in-report", "name": "c", "type": "image/png"}]}]})
    await mod._release(None, study, {"clip-in-use", "shot-in-use", "in-report", "orphan"})
    assert deleted == ["orphan"]


async def test_an_unknown_report_link_is_not_found_and_a_known_one_adopts_its_organisation(monkeypatch):
    adopted = []

    async def allow(_db):
        pass

    async def adopt(_db, account_id):
        adopted.append(account_id)

    async def org(_db, _id):
        return "Harbourside"

    monkeypatch.setattr(mod, "allow_cross_account", allow)
    monkeypatch.setattr(mod, "adopt_account_scope", adopt)
    monkeypatch.setattr(mod, "_organisation_name", org)
    monkeypatch.setattr(mod, "_media_url", lambda key, *a: f"signed:{key}")

    with pytest.raises(HTTPException) as caught:
        await mod.usability_report("nope", _Db([]))
    assert caught.value.status_code == 404

    study = _study(report_token="t", report={"title": "Pilot", "insights": [
        {"title": "A", "clip": {"key": "k", "name": "c.mp4", "type": "video/mp4"},
         "screenshots": [{"key": "s", "name": "s.png", "type": "image/png"}]},
        {"title": "B", "clip": None}]})

    out = await mod.usability_report("t", _Db([study]))
    assert adopted == [study.account_id]
    assert out["organisation"] == "Harbourside"
    assert out["insights"][0]["clip"] == {"name": "c.mp4", "type": "video/mp4", "url": "signed:k"}
    assert out["insights"][0]["screenshots"] == [{"name": "s.png", "type": "image/png", "url": "signed:s"}]
    assert out["insights"][1]["clip"] is None and out["insights"][1]["screenshots"] == []
    assert "key" not in str(out["insights"])

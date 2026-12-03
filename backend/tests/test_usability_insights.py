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
from app.studio.usability.models import Insight, Study
from app.studio.usability.schemas import InsightWrite


def _study(**kw) -> Study:
    return Study(id=uuid4(), account_id=uuid4(), name="Pilot", content={"tasks": [{"id": "t1", "title": "Sign up"}]}, **kw)


def _data(p1, p2, o1, o2):
    return {
        "research_questions": ["Can people sign up?"],
        "tasks": [{"id": "t1", "title": "Sign up"}],
        "participants": [
            {"id": p1, "code": "P1", "role": "Nurse", "company": "Acme", "completed": True, "session_notes": ""},
            {"id": p2, "code": "P2", "role": "", "company": "", "completed": False, "session_notes": ""},
        ],
        "observations": [
            {"id": o1, "task_id": "t1", "text": "Missed the button", "participant_ids": [str(p1)], "seen_by": ["P1"]},
            {"id": o2, "task_id": None, "text": "Read every label", "participant_ids": [str(p1), str(p2)], "seen_by": ["P1", "P2"]},
        ],
        "metrics": [
            {"task_id": "t1", "success": {"mean": 0.5, "count": 2}, "time_seconds": {"mean": 61.0}, "rating": {"mean": 7.0}}
        ],
    }


def _report(study, insight_row, p1, p2, o1, o2):
    data = _data(p1, p2, o1, o2)
    observations = {str(o["id"]): o for o in data["observations"]}
    codes = {str(p1): "P1", str(p2): "P2"}
    items = [mod._insight_out(insight_row, observations, codes)]
    return mod._build_report(study, data, items, {str(insight_row.id): insight_row}), items


def test_an_insight_reaches_everyone_any_of_its_observations_was_seen_with_once_each(monkeypatch):
    monkeypatch.setattr(mod, "_clip_url", lambda *a: None)
    p1, p2, o1, o2 = uuid4(), uuid4(), uuid4(), uuid4()
    row = Insight(id=uuid4(), title="Labels confuse", observation_ids=[str(o1), str(o2), str(uuid4())],
                  quotes=[{"text": "Where is it?", "participant_id": str(p2)}], created_at=datetime(2026, 12, 1))
    _, [item] = _report(_study(), row, p1, p2, o1, o2)
    assert item["reach"] == 2 and item["seen_by"] == ["P1", "P2"]
    # an observation deleted since drops out
    assert item["observation_ids"] == [str(o1), str(o2)]
    assert item["quotes"][0]["code"] == "P2"


def test_the_report_names_participants_by_code_only_and_never_hands_out_the_clip_key(monkeypatch):
    monkeypatch.setattr(mod, "_clip_url", lambda *a: None)
    p1, p2, o1, o2 = uuid4(), uuid4(), uuid4(), uuid4()
    row = Insight(id=uuid4(), title="Labels confuse", severity="high", recommendation="Rename them",
                  observation_ids=[str(o1)], quotes=[{"text": "Hmm", "participant_id": str(p1)}],
                  clip_key="usability-clips/a/b/c/d/clip.mp4", clip_name="clip.mp4", clip_type="video/mp4",
                  created_at=datetime(2026, 12, 1))
    report, _ = _report(_study(), row, p1, p2, o1, o2)
    text = str(report)
    assert "Acme" not in text and "Nurse" not in text and str(p1) not in text
    assert report["insights"][0]["quotes"] == [{"text": "Hmm", "code": "P1"}]
    assert report["insights"][0]["observations"] == [{"text": "Missed the button", "task": "Task 1: Sign up", "count": 1}]
    assert report["participants"] == 2 and report["completed"] == 1
    # The snapshot keeps the key, to sign a fresh link on each read; the
    # public route swaps it for that link (the last test here).


def test_the_report_is_rebuilt_the_same_so_staleness_is_a_plain_comparison(monkeypatch):
    monkeypatch.setattr(mod, "_clip_url", lambda *a: "https://signed/" + str(uuid4()))  # differs every call
    p1, p2, o1, o2 = uuid4(), uuid4(), uuid4(), uuid4()
    row = Insight(id=uuid4(), title="T", observation_ids=[str(o1)], quotes=[], clip_key="k", clip_name="c.mp4",
                  clip_type="video/mp4", created_at=datetime(2026, 12, 1))
    first, _ = _report(_study(), row, p1, p2, o1, o2)
    second, _ = _report(_study(), row, p1, p2, o1, o2)
    assert first == second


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


async def test_an_insight_may_only_group_this_studys_observations():
    study = _study()
    mine = uuid4()
    insight = Insight(id=uuid4(), title="T", observation_ids=[], quotes=[])
    with pytest.raises(HTTPException) as caught:
        await mod._apply(_Db([mine]), study, insight, InsightWrite(observation_ids=[mine, uuid4()]))
    assert caught.value.status_code == 422
    await mod._apply(_Db([mine]), study, insight, InsightWrite(observation_ids=[mine, mine]))
    assert insight.observation_ids == [str(mine)]


async def test_a_quote_may_only_name_this_studys_participants_and_blank_ones_are_dropped(monkeypatch):
    study = _study()
    p1 = uuid4()

    async def people(_db, _study):
        return [type("P", (), {"id": p1})()]

    monkeypatch.setattr(mod, "_participants", people)
    insight = Insight(id=uuid4(), title="T", observation_ids=[], quotes=[])
    with pytest.raises(HTTPException):
        await mod._apply(_Db([]), study, insight, InsightWrite(quotes=[{"text": "x", "participant_id": str(uuid4())}]))
    await mod._apply(
        _Db([]), study, insight,
        InsightWrite(quotes=[{"text": "  Said it  ", "participant_id": str(p1)}, {"text": " "}, {"text": "Anon"}]),
    )
    assert insight.quotes == [{"text": "Said it", "participant_id": str(p1)}, {"text": "Anon", "participant_id": None}]


def test_severity_is_one_of_three_or_none():
    assert InsightWrite(severity="high").severity == "high"
    assert InsightWrite(severity="").severity == ""
    with pytest.raises(ValueError):
        InsightWrite(severity="urgent")


def test_a_clip_is_a_video_by_type_or_by_extension():
    assert mod._clip_type("a.mp4", "video/mp4; codecs=avc1") == "video/mp4"
    assert mod._clip_type("a.mov", "") == "video/quicktime"
    with pytest.raises(HTTPException) as caught:
        mod._clip_type("a.html", "text/html")
    assert caught.value.status_code == 415
    assert mod._clip_looks_right("video/mp4", b"\x00\x00\x00\x18ftypmp42")
    assert mod._clip_looks_right("video/webm", b"\x1a\x45\xdf\xa3....")
    assert not mod._clip_looks_right("video/mp4", b"<html><body>")


def test_confirming_a_clip_only_accepts_this_insights_own_upload_key():
    source = inspect.getsource(mod.confirm_usability_clip)
    assert "payload.key.startswith(_clip_prefix(insight))" in source and '".." in payload.key' in source


async def test_a_clip_the_published_report_still_shows_is_kept(monkeypatch):
    deleted = []

    async def delete(key):
        deleted.append(key)

    async def rows(_db, _study):
        return [Insight(clip_key="in-use")]

    monkeypatch.setattr(mod.storage, "delete_object", delete)
    monkeypatch.setattr(mod, "_rows", rows)
    monkeypatch.setattr(mod, "get_settings", lambda: type("S", (), {"documents_bucket": "b"})())
    study = _study(report={"insights": [{"clip": {"key": "in-report", "name": "c", "type": "video/mp4"}}]})
    await mod._release_clips(None, study, {"in-use", "in-report", "orphan"})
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
    monkeypatch.setattr(mod, "_clip_url", lambda key, *a: f"signed:{key}")

    with pytest.raises(HTTPException) as caught:
        await mod.usability_report("nope", _Db([]))
    assert caught.value.status_code == 404

    study = _study(report_token="t", report={"title": "Pilot", "insights": [
        {"title": "A", "clip": {"key": "k", "name": "c.mp4", "type": "video/mp4"}}, {"title": "B", "clip": None}]})

    class _CommitDb(_Db):
        async def commit(self):
            pass

    out = await mod.usability_report("t", _CommitDb([study]))
    assert adopted == [study.account_id]
    assert out["organisation"] == "Harbourside"
    assert out["insights"][0]["clip"] == {"name": "c.mp4", "type": "video/mp4", "url": "signed:k"}
    assert out["insights"][1]["clip"] is None


def test_insights_rank_by_severity_then_reach_then_age_with_unrated_last():
    from app.studio.usability.content import rank_insights

    def i(name, severity, reach, day):
        return {"title": name, "severity": severity, "reach": reach, "created_at": datetime(2026, 12, day)}

    ranked = rank_insights([
        i("unrated, everyone", "", 9, 1),
        i("medium, everyone", "medium", 9, 2),
        i("high, one person", "high", 1, 3),
        i("high, three, newer", "high", 3, 5),
        i("high, three, older", "high", 3, 4),
        i("low", "low", 9, 6),
    ])
    assert [x["title"] for x in ranked] == [
        "high, three, older", "high, three, newer", "high, one person", "medium, everyone", "low", "unrated, everyone",
    ]

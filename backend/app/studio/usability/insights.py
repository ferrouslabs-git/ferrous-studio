"""Insights and recommendations, and the public findings report.

An **insight** groups a study's observations under one statement of what they
mean, with a recommended fix, quotes from participants that support it and at
most one video clip. The clip goes from the browser straight to the documents
bucket (a presigned PUT) and is confirmed afterwards, like a project document.

The **public report** is a snapshot of the insights, built when it is
generated and kept on the study (``Study.report``), so the team can keep
drafting while the client holds the link. Its page (``/report/<token>``) has no
sign-in: holding the link is the proof, as with a participant's session link.
It finds the study by token with a cross-account read, then adopts that
study's organisation, so row-level security confines everything after. It
names participants by code only (P1, P2...), never by name or company, and it
keeps working after the study is closed: a report is read after the round.

A clip object is deleted only once nothing points at it: not an insight, and
not the published snapshot (``_release_clips``).

Every editor route needs ``data:write`` like the rest of the usability routes,
and none takes the project lock (lineage state, like the board).
"""
from __future__ import annotations

import secrets
from typing import Any
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.database import get_db
from app.auth.security import require_permission
from app.auth.security.scope_context import ScopeContext
from app.config import get_settings

from .. import storage
from ..common import adopt_account_scope, allow_cross_account, get_project
from ..documents import sanitise_filename
from ..models import utc_now
from . import content as rules
from .models import Insight, Observation, Study
from .routes import BASE, _insights, _organisation_name, _participants, _study
from .schemas import ClipConfirm, ClipRequest, InsightWrite

router = APIRouter()
report_router = APIRouter(prefix="/usability/report")

#: A clip is a short excerpt of a session recording, not the recording.
MAX_CLIP_BYTES = 200 * 1024 * 1024

#: What a clip may be, and how its first bytes must look. MP4 and QuickTime
#: carry "ftyp" at offset 4; WebM is an EBML document.
CLIP_TYPES: dict[str, tuple[str, ...]] = {"video/mp4": ("mp4", "m4v"), "video/webm": ("webm",), "video/quicktime": ("mov",)}


def _clip_looks_right(content_type: str, head: bytes) -> bool:
    if content_type == "video/webm":
        return head.startswith(b"\x1a\x45\xdf\xa3")
    return head[4:8] == b"ftyp"


def _clip_prefix(insight: Insight) -> str:
    return f"usability-clips/{insight.account_id}/{insight.study_id}/{insight.id}/"


def _bucket() -> None:
    if not get_settings().documents_bucket:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Clip storage is not configured (DOCUMENTS_BUCKET)",
        )


def _clip_url(key: str, name: str, content_type: str) -> str | None:
    """A short-lived link that plays the clip inline. None without a bucket."""
    if not get_settings().documents_bucket:
        return None
    return storage.presign_get(key, name, get_settings().presign_ttl_seconds, inline_as=content_type)


# ── lookups ─────────────────────────────────────────────────────────────────


async def _rows(db: AsyncSession, study: Study) -> list[Insight]:
    return list(
        (
            await db.execute(
                select(Insight)
                .where(Insight.study_id == study.id, Insight.account_id == study.account_id)
                .order_by(Insight.created_at.asc())
            )
        ).scalars()
    )


async def _insight(db: AsyncSession, study: Study, insight_id: UUID, *, lock: bool = False) -> Insight:
    query = select(Insight).where(
        Insight.id == insight_id, Insight.study_id == study.id, Insight.account_id == study.account_id
    )
    if lock:
        query = query.with_for_update()
    insight = (await db.execute(query)).scalar_one_or_none()
    if insight is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Insight not found")
    return insight


def _reach(insight: Insight, observations: dict[str, dict[str, Any]]) -> list[str]:
    """The participants any of the insight's observations was seen with, once each."""
    seen: set[str] = set()
    for oid in insight.observation_ids or []:
        seen.update(observations.get(oid, {}).get("participant_ids", []))
    return sorted(seen)


def _insight_out(insight: Insight, observations: dict[str, dict[str, Any]], codes: dict[str, str]) -> dict[str, Any]:
    reach = [pid for pid in _reach(insight, observations) if pid in codes]
    clip = None
    if insight.clip_key:
        clip = {
            "name": insight.clip_name,
            "type": insight.clip_type,
            "size": insight.clip_size,
            "url": _clip_url(insight.clip_key, insight.clip_name or "clip", insight.clip_type or "video/mp4"),
        }
    return {
        "id": insight.id,
        "title": insight.title,
        "severity": insight.severity or "",
        "recommendation": insight.recommendation or "",
        # an observation deleted since drops out
        "observation_ids": [oid for oid in insight.observation_ids or [] if oid in observations],
        "quotes": [
            {"text": q.get("text", ""), "participant_id": q.get("participant_id"),
             "code": codes.get(q.get("participant_id") or "", "")}
            for q in insight.quotes or []
        ],
        "reach": len(reach),
        "seen_by": sorted((codes[pid] for pid in reach), key=_code_order),
        "clip": clip,
        "created_at": insight.created_at,
    }


def _code_order(code: str) -> tuple[int, str]:
    digits = code[1:]
    return (int(digits), code) if digits.isdigit() else (1 << 30, code)


# ── the snapshot ────────────────────────────────────────────────────────────


def _build_report(study: Study, data: dict[str, Any], insights: list[dict[str, Any]], rows: dict[str, Insight]) -> dict[str, Any]:
    """What the public report shows, from the insights as they are now.

    Deterministic, so comparing it with the stored snapshot says whether the
    report is behind. Participants appear by code only."""
    observations = {str(o["id"]): o for o in data["observations"]}
    titles = {t["id"]: t["title"] for t in data["tasks"]}
    people = data["participants"]

    def task_label(task_id: str | None) -> str:
        if task_id is None or task_id not in titles:
            return "General"
        index = [t["id"] for t in data["tasks"]].index(task_id) + 1
        return f"Task {index}" + (f": {titles[task_id]}" if titles[task_id] else "")

    out_insights = []
    for item in rules.rank_insights(insights):
        row = rows[str(item["id"])]
        out_insights.append(
            {
                "id": str(item["id"]),
                "title": item["title"],
                "severity": item["severity"],
                "recommendation": item["recommendation"],
                "reach": item["reach"],
                "observations": [
                    {
                        "text": observations[oid]["text"],
                        "task": task_label(observations[oid]["task_id"]),
                        "count": len(observations[oid]["seen_by"]),
                    }
                    for oid in item["observation_ids"]
                ],
                "quotes": [{"text": q["text"], "code": q["code"]} for q in item["quotes"] if q["text"]],
                "clip": (
                    {"key": row.clip_key, "name": row.clip_name, "type": row.clip_type} if row.clip_key else None
                ),
            }
        )
    return {
        "title": study.name,
        "research_questions": data["research_questions"],
        "participants": len(people),
        "completed": sum(1 for p in people if p["completed"]),
        "tasks": [
            {
                "title": task_label(m["task_id"]),
                "success": m["success"]["mean"],
                "time_seconds": m["time_seconds"]["mean"],
                "rating": m["rating"]["mean"],
                "count": m["success"]["count"],
            }
            for m in data["metrics"]
        ],
        "insights": out_insights,
    }


def _report_keys(report: dict[str, Any] | None) -> set[str]:
    return {i["clip"]["key"] for i in (report or {}).get("insights", []) if i.get("clip")}


async def _release_clips(db: AsyncSession, study: Study, keys: set[str]) -> None:
    """Delete the clip objects among ``keys`` that nothing points at any more."""
    if not keys or not get_settings().documents_bucket:
        return
    in_use = {i.clip_key for i in await _rows(db, study) if i.clip_key} | _report_keys(study.report)
    for key in keys - in_use:
        await storage.delete_object(key)


async def _listing(db: AsyncSession, study: Study) -> dict[str, Any]:
    data = await _insights(db, study)
    observations = {str(o["id"]): o for o in data["observations"]}
    codes = {str(p["id"]): p["code"] for p in data["participants"]}
    rows = await _rows(db, study)
    insights = rules.rank_insights([_insight_out(i, observations, codes) for i in rows])
    report = None
    if study.report_token:
        fresh = _build_report(study, data, insights, {str(i.id): i for i in rows})
        report = {
            "token": study.report_token,
            "published_at": study.report_published_at,
            "stale": fresh != study.report,
        }
    return {
        "insights": insights,
        "observations": data["observations"],
        "tasks": data["tasks"],
        "participants": [{"id": p["id"], "code": p["code"]} for p in data["participants"]],
        "report": report,
    }


# ── the editor's routes ─────────────────────────────────────────────────────


@router.get(f"{BASE}/studies/{{study_id}}/findings")
async def list_usability_insights(
    project_id: UUID,
    study_id: UUID,
    ctx: ScopeContext = Depends(require_permission("data:write")),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """The insights in report order, the observations they group, and
    whether the public report is shared and up to date."""
    return await _listing(db, await _study(db, await get_project(db, project_id, ctx), study_id))


async def _apply(db: AsyncSession, study: Study, insight: Insight, payload: InsightWrite) -> None:
    sent = payload.model_fields_set
    if "title" in sent:
        if not payload.title:
            raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Say what the insight is")
        insight.title = payload.title
    if "severity" in sent:
        insight.severity = payload.severity or None
    if "recommendation" in sent:
        insight.recommendation = payload.recommendation or None
    if "observation_ids" in sent:
        known = {
            str(i)
            for i in (
                await db.execute(
                    select(Observation.id).where(
                        Observation.study_id == study.id, Observation.account_id == study.account_id
                    )
                )
            ).scalars()
        }
        wanted = list(dict.fromkeys(str(i) for i in payload.observation_ids or []))
        if not set(wanted) <= known:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Every observation must belong to this study"
            )
        insight.observation_ids = wanted
    if "quotes" in sent:
        people = {str(p.id) for p in await _participants(db, study)}
        quotes = []
        for q in payload.quotes or []:
            pid = str(q.participant_id) if q.participant_id else None
            if pid is not None and pid not in people:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="A quote's participant must belong to this study",
                )
            if q.text:
                quotes.append({"text": q.text, "participant_id": pid})
        insight.quotes = quotes


@router.post(f"{BASE}/studies/{{study_id}}/findings", status_code=status.HTTP_201_CREATED)
async def add_usability_insight(
    project_id: UUID,
    study_id: UUID,
    payload: InsightWrite,
    ctx: ScopeContext = Depends(require_permission("data:write")),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    study = await _study(db, await get_project(db, project_id, ctx), study_id)
    if not payload.title:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Say what the insight is")
    insight = Insight(id=uuid4(), account_id=study.account_id, study_id=study.id, title=payload.title,
                      observation_ids=[], quotes=[])
    await _apply(db, study, insight, payload)
    db.add(insight)
    await db.flush()
    out = await _listing(db, study)
    await db.commit()
    return out


@router.patch(f"{BASE}/studies/{{study_id}}/findings/{{insight_id}}")
async def update_usability_insight(
    project_id: UUID,
    study_id: UUID,
    insight_id: UUID,
    payload: InsightWrite,
    ctx: ScopeContext = Depends(require_permission("data:write")),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Only the fields sent change. ``observation_ids`` and ``quotes`` are
    replaced whole, so the row is locked while they are."""
    study = await _study(db, await get_project(db, project_id, ctx), study_id)
    insight = await _insight(db, study, insight_id, lock=True)
    await _apply(db, study, insight, payload)
    await db.flush()
    out = await _listing(db, study)
    await db.commit()
    return out


@router.delete(f"{BASE}/studies/{{study_id}}/findings/{{insight_id}}")
async def delete_usability_insight(
    project_id: UUID,
    study_id: UUID,
    insight_id: UUID,
    ctx: ScopeContext = Depends(require_permission("data:write")),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Its observations stay; they are only ungrouped. Its clip goes unless
    the published report still shows it."""
    study = await _study(db, await get_project(db, project_id, ctx), study_id)
    insight = await _insight(db, study, insight_id)
    key = insight.clip_key
    await db.delete(insight)
    await db.flush()
    if key:
        await _release_clips(db, study, {key})
    out = await _listing(db, study)
    await db.commit()
    return out


# ── the clip ────────────────────────────────────────────────────────────────


def _clip_type(filename: str, content_type: str) -> str:
    content_type = (content_type or "").split(";")[0].strip().lower()
    extension = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
    for allowed, extensions in CLIP_TYPES.items():
        if content_type == allowed or (not content_type and extension in extensions):
            return allowed
    raise HTTPException(
        status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE, detail="A clip must be an MP4, WebM or MOV video"
    )


@router.post(f"{BASE}/studies/{{study_id}}/findings/{{insight_id}}/clip")
async def request_usability_clip_upload(
    project_id: UUID,
    study_id: UUID,
    insight_id: UUID,
    payload: ClipRequest,
    ctx: ScopeContext = Depends(require_permission("data:write")),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Where the browser PUTs the clip. Nothing changes until it is confirmed,
    so the insight keeps its current clip if the upload is abandoned."""
    _bucket()
    study = await _study(db, await get_project(db, project_id, ctx), study_id)
    insight = await _insight(db, study, insight_id)
    if payload.size_bytes > MAX_CLIP_BYTES:
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail=f"A clip may be at most {MAX_CLIP_BYTES // (1024 * 1024)} MB",
        )
    filename = sanitise_filename(payload.filename)
    content_type = _clip_type(filename, payload.content_type)
    key = f"{_clip_prefix(insight)}{uuid4()}/{filename}"
    ttl = get_settings().presign_ttl_seconds
    return {
        "key": key,
        "filename": filename,
        "content_type": content_type,
        "size_bytes": payload.size_bytes,
        "upload_url": storage.presign_put(key, content_type, payload.size_bytes, ttl),
        "headers": {"Content-Type": content_type},
        "expires_in": ttl,
    }


@router.post(f"{BASE}/studies/{{study_id}}/findings/{{insight_id}}/clip/confirm")
async def confirm_usability_clip(
    project_id: UUID,
    study_id: UUID,
    insight_id: UUID,
    payload: ClipConfirm,
    ctx: ScopeContext = Depends(require_permission("data:write")),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Check the upload is the file that was asked for, then make it the
    insight's clip. The previous clip goes unless the report still shows it."""
    _bucket()
    study = await _study(db, await get_project(db, project_id, ctx), study_id)
    insight = await _insight(db, study, insight_id, lock=True)
    # The key comes back from the browser: it may only name this insight's own uploads.
    if not payload.key.startswith(_clip_prefix(insight)) or ".." in payload.key:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="That is not this insight's upload")
    try:
        info = await storage.head_object(payload.key)
    except storage.ObjectMissing:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="The upload has not completed") from None
    content_type = _clip_type(payload.filename, payload.content_type)
    stored = (info.content_type or "").split(";")[0].strip().lower()
    head = await storage.read_object(payload.key, (0, 11))
    if info.size > MAX_CLIP_BYTES or stored != content_type or not _clip_looks_right(content_type, head):
        await storage.delete_object(payload.key)
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="The upload is not a video clip")
    previous = insight.clip_key
    insight.clip_key = payload.key
    insight.clip_name = sanitise_filename(payload.filename)
    insight.clip_type = content_type
    insight.clip_size = info.size
    await db.flush()
    if previous and previous != payload.key:
        await _release_clips(db, study, {previous})
    out = await _listing(db, study)
    await db.commit()
    return out


@router.delete(f"{BASE}/studies/{{study_id}}/findings/{{insight_id}}/clip")
async def remove_usability_clip(
    project_id: UUID,
    study_id: UUID,
    insight_id: UUID,
    ctx: ScopeContext = Depends(require_permission("data:write")),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    study = await _study(db, await get_project(db, project_id, ctx), study_id)
    insight = await _insight(db, study, insight_id, lock=True)
    previous = insight.clip_key
    insight.clip_key = insight.clip_name = insight.clip_type = None
    insight.clip_size = None
    await db.flush()
    if previous:
        await _release_clips(db, study, {previous})
    out = await _listing(db, study)
    await db.commit()
    return out


# ── publishing ──────────────────────────────────────────────────────────────


@router.post(f"{BASE}/studies/{{study_id}}/report")
async def publish_usability_report(
    project_id: UUID,
    study_id: UUID,
    ctx: ScopeContext = Depends(require_permission("data:write")),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Generate the public report, or bring a shared one up to date. The link
    stays the same when it is updated."""
    study = await _study(db, await get_project(db, project_id, ctx), study_id)
    rows = await _rows(db, study)
    data = await _insights(db, study)
    observations = {str(o["id"]): o for o in data["observations"]}
    codes = {str(p["id"]): p["code"] for p in data["participants"]}
    insights = rules.rank_insights([_insight_out(i, observations, codes) for i in rows])
    before = _report_keys(study.report)
    study.report = _build_report(study, data, insights, {str(i.id): i for i in rows})
    study.report_published_at = utc_now()
    if not study.report_token:
        study.report_token = secrets.token_urlsafe(32)
    await db.flush()
    await _release_clips(db, study, before)
    out = await _listing(db, study)
    await db.commit()
    return out


@router.delete(f"{BASE}/studies/{{study_id}}/report")
async def unpublish_usability_report(
    project_id: UUID,
    study_id: UUID,
    ctx: ScopeContext = Depends(require_permission("data:write")),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Stop sharing: the link stops working at once. Generating again gives a new link."""
    study = await _study(db, await get_project(db, project_id, ctx), study_id)
    before = _report_keys(study.report)
    study.report_token = None
    study.report = None
    study.report_published_at = None
    await db.flush()
    await _release_clips(db, study, before)
    out = await _listing(db, study)
    await db.commit()
    return out


async def release_study_clips(db: AsyncSession, study: Study) -> None:
    """Every clip object a study holds, for when the study is deleted."""
    if not get_settings().documents_bucket:
        return
    keys = {i.clip_key for i in await _rows(db, study) if i.clip_key} | _report_keys(study.report)
    for key in keys:
        await storage.delete_object(key)


# ── the public report: no sign-in, the token is the proof ───────────────────


@report_router.get("/{token}", include_in_schema=False)
async def usability_report(token: str, db: AsyncSession = Depends(get_db)) -> dict[str, Any]:
    await allow_cross_account(db)
    study = (await db.execute(select(Study).where(Study.report_token == token))).scalar_one_or_none()
    if study is None or study.report is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="This report is not shared")
    await adopt_account_scope(db, study.account_id)
    report = study.report
    out = {
        **report,
        "organisation": await _organisation_name(db, study.account_id),
        "published_at": study.report_published_at,
        "insights": [
            {
                **item,
                "clip": (
                    {"name": item["clip"]["name"], "type": item["clip"]["type"],
                     "url": _clip_url(item["clip"]["key"], item["clip"]["name"], item["clip"]["type"])}
                    if item.get("clip") else None
                ),
            }
            for item in report.get("insights", [])
        ],
    }
    await db.commit()
    return out

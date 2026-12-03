"""Insights and recommendations, and the public findings report.

An **insight** is one finding of the study, written up: what it is, how
severe, a recommended fix, quotes from participants that support it, at most
one video clip and any number of annotated screenshots. Clips and screenshots
go from the browser straight to the documents bucket (a presigned PUT) and are
confirmed afterwards, like a project document; the row only holds their keys.

The **public report** is a snapshot of the insights, built when it is
generated and kept on the study (``Study.report``), so the team can keep
drafting while the client holds the link. Its page (``/report/<token>``) has no
sign-in: holding the link is the proof, as with a participant's session link.
It finds the study by token with a cross-account read, then adopts that
study's organisation, so row-level security confines everything after. It
names participants by code only (P1, P2...), never by name or company, and it
keeps working after the study is closed: a report is read after the round.

A media object is deleted only once nothing points at it: not an insight, and
not the published snapshot (``_release``).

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
from .models import Insight, Study
from .routes import BASE, _insights, _organisation_name, _participants, _study
from .schemas import ClipConfirm, ClipRequest, InsightWrite

router = APIRouter()
report_router = APIRouter(prefix="/usability/report")


class _Kind:
    """What one kind of media may be: its types (with extensions), how its
    first bytes must look, and how large it may be."""

    def __init__(self, noun: str, rule: str, types: dict[str, tuple[str, ...]], max_bytes: int, signatures: dict[str, Any]):
        self.noun = noun
        self.rule = rule
        self.types = types
        self.max_bytes = max_bytes
        self.signatures = signatures

    def resolve(self, filename: str, content_type: str) -> str:
        content_type = (content_type or "").split(";")[0].strip().lower()
        extension = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
        for allowed, extensions in self.types.items():
            if content_type == allowed or (not content_type and extension in extensions):
                return allowed
        raise HTTPException(status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE, detail=self.rule)

    def looks_right(self, content_type: str, head: bytes) -> bool:
        return self.signatures[content_type](head)


#: A clip is a short excerpt of a session recording, not the recording. MP4
#: and QuickTime carry "ftyp" at offset 4; WebM is an EBML document.
CLIP = _Kind(
    "video clip",
    "A clip must be an MP4, WebM or MOV video",
    {"video/mp4": ("mp4", "m4v"), "video/webm": ("webm",), "video/quicktime": ("mov",)},
    200 * 1024 * 1024,
    {
        "video/mp4": lambda h: h[4:8] == b"ftyp",
        "video/quicktime": lambda h: h[4:8] == b"ftyp",
        "video/webm": lambda h: h.startswith(b"\x1a\x45\xdf\xa3"),
    },
)

#: A screenshot, usually the annotation editor's flattened PNG.
SCREENSHOT = _Kind(
    "screenshot",
    "A screenshot must be a PNG, JPEG or WebP image",
    {"image/png": ("png",), "image/jpeg": ("jpg", "jpeg"), "image/webp": ("webp",)},
    10 * 1024 * 1024,
    {
        "image/png": lambda h: h.startswith(b"\x89PNG"),
        "image/jpeg": lambda h: h.startswith(b"\xff\xd8\xff"),
        "image/webp": lambda h: h[:4] == b"RIFF" and h[8:12] == b"WEBP",
    },
)

MAX_CLIP_BYTES = CLIP.max_bytes
MAX_SCREENSHOTS = 20


def _prefix(insight: Insight) -> str:
    return f"usability-insights/{insight.account_id}/{insight.study_id}/{insight.id}/"


def _bucket() -> None:
    if not get_settings().documents_bucket:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Media storage is not configured (DOCUMENTS_BUCKET)",
        )


def _media_url(key: str, name: str, content_type: str) -> str | None:
    """A short-lived link to the object, served inline. None without a bucket."""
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


def _keys(insight: Insight) -> set[str]:
    keys = {s["key"] for s in insight.screenshots or []}
    if insight.clip_key:
        keys.add(insight.clip_key)
    return keys


def _insight_out(insight: Insight, codes: dict[str, str]) -> dict[str, Any]:
    clip = None
    if insight.clip_key:
        clip = {
            "name": insight.clip_name,
            "type": insight.clip_type,
            "size": insight.clip_size,
            "url": _media_url(insight.clip_key, insight.clip_name or "clip", insight.clip_type or "video/mp4"),
        }
    return {
        "id": insight.id,
        "title": insight.title,
        "severity": insight.severity or "",
        "recommendation": insight.recommendation or "",
        "quotes": [
            {"text": q.get("text", ""), "participant_id": q.get("participant_id"),
             "code": codes.get(q.get("participant_id") or "", "")}
            for q in insight.quotes or []
        ],
        "clip": clip,
        "screenshots": [
            {"id": s["id"], "name": s["name"], "type": s["type"], "url": _media_url(s["key"], s["name"], s["type"])}
            for s in insight.screenshots or []
        ],
        "created_at": insight.created_at,
    }


# ── the snapshot ────────────────────────────────────────────────────────────


def _build_report(study: Study, data: dict[str, Any], rows: list[Insight]) -> dict[str, Any]:
    """What the public report shows, from the insights as they are now.

    Deterministic, so comparing it with the stored snapshot says whether the
    report is behind. Participants appear by code only. Media are kept as
    keys; the public route signs a fresh link for each on every read."""
    codes = {str(p["id"]): p["code"] for p in data["participants"]}
    titles = {t["id"]: t["title"] for t in data["tasks"]}
    order = [t["id"] for t in data["tasks"]]
    people = data["participants"]
    by_id = {str(r.id): r for r in rows}

    def task_label(task_id: str) -> str:
        index = order.index(task_id) + 1
        return f"Task {index}" + (f": {titles[task_id]}" if titles[task_id] else "")

    ranked = rules.rank_insights(
        [{"id": str(r.id), "severity": r.severity or "", "created_at": r.created_at} for r in rows]
    )
    out = []
    for item in ranked:
        row = by_id[item["id"]]
        out.append(
            {
                "id": item["id"],
                "title": row.title,
                "severity": row.severity or "",
                "recommendation": row.recommendation or "",
                "quotes": [
                    {"text": q["text"], "code": codes.get(q.get("participant_id") or "", "")}
                    for q in row.quotes or [] if q.get("text")
                ],
                "clip": {"key": row.clip_key, "name": row.clip_name, "type": row.clip_type} if row.clip_key else None,
                "screenshots": [{"key": s["key"], "name": s["name"], "type": s["type"]} for s in row.screenshots or []],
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
        "insights": out,
    }


def _report_keys(report: dict[str, Any] | None) -> set[str]:
    keys: set[str] = set()
    for item in (report or {}).get("insights", []):
        if item.get("clip"):
            keys.add(item["clip"]["key"])
        keys.update(s["key"] for s in item.get("screenshots", []))
    return keys


async def _release(db: AsyncSession, study: Study, keys: set[str]) -> None:
    """Delete the media objects among ``keys`` that nothing points at any more."""
    if not keys or not get_settings().documents_bucket:
        return
    in_use = set().union(*(_keys(i) for i in await _rows(db, study))) | _report_keys(study.report)
    for key in keys - in_use:
        await storage.delete_object(key)


async def _listing(db: AsyncSession, study: Study) -> dict[str, Any]:
    data = await _insights(db, study)
    codes = {str(p["id"]): p["code"] for p in data["participants"]}
    rows = await _rows(db, study)
    insights = rules.rank_insights([_insight_out(i, codes) for i in rows])
    report = None
    if study.report_token:
        report = {
            "token": study.report_token,
            "published_at": study.report_published_at,
            "stale": _build_report(study, data, rows) != study.report,
        }
    return {
        "insights": insights,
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
    """The insights in report order, the participants quotes may name, and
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
    """The listing comes back with ``created`` naming the new insight, so its
    clip and screenshots can be uploaded to it next."""
    study = await _study(db, await get_project(db, project_id, ctx), study_id)
    if not payload.title:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Say what the insight is")
    insight = Insight(id=uuid4(), account_id=study.account_id, study_id=study.id, title=payload.title,
                      quotes=[], screenshots=[])
    await _apply(db, study, insight, payload)
    db.add(insight)
    await db.flush()
    out = {**await _listing(db, study), "created": insight.id}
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
    """Only the fields sent change; ``quotes`` is replaced whole, so the row
    is locked while it is."""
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
    """Its clip and screenshots go too, unless the published report still shows them."""
    study = await _study(db, await get_project(db, project_id, ctx), study_id)
    insight = await _insight(db, study, insight_id)
    keys = _keys(insight)
    await db.delete(insight)
    await db.flush()
    await _release(db, study, keys)
    out = await _listing(db, study)
    await db.commit()
    return out


# ── media: the clip and the screenshots ─────────────────────────────────────


def _ticket(insight: Insight, kind: _Kind, payload: ClipRequest) -> dict[str, Any]:
    """Where the browser PUTs the file. Nothing changes until it is confirmed,
    so an abandoned upload leaves the insight as it was."""
    _bucket()
    if payload.size_bytes > kind.max_bytes:
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail=f"That file is over {kind.max_bytes // (1024 * 1024)} MB",
        )
    filename = sanitise_filename(payload.filename)
    content_type = kind.resolve(filename, payload.content_type)
    key = f"{_prefix(insight)}{uuid4()}/{filename}"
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


async def _verify(insight: Insight, kind: _Kind, payload: ClipConfirm) -> tuple[str, int]:
    """Check the upload is the file that was asked for. Returns its type and size."""
    _bucket()
    # The key comes back from the browser: it may only name this insight's own uploads.
    if not payload.key.startswith(_prefix(insight)) or ".." in payload.key:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="That is not this insight's upload")
    try:
        info = await storage.head_object(payload.key)
    except storage.ObjectMissing:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="The upload has not completed") from None
    content_type = kind.resolve(payload.filename, payload.content_type)
    stored = (info.content_type or "").split(";")[0].strip().lower()
    head = await storage.read_object(payload.key, (0, 15))
    if info.size > kind.max_bytes or stored != content_type or not kind.looks_right(content_type, head):
        await storage.delete_object(payload.key)
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=f"The upload is not a {kind.noun}")
    return content_type, info.size


@router.post(f"{BASE}/studies/{{study_id}}/findings/{{insight_id}}/clip")
async def request_usability_clip_upload(
    project_id: UUID,
    study_id: UUID,
    insight_id: UUID,
    payload: ClipRequest,
    ctx: ScopeContext = Depends(require_permission("data:write")),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    study = await _study(db, await get_project(db, project_id, ctx), study_id)
    return _ticket(await _insight(db, study, insight_id), CLIP, payload)


@router.post(f"{BASE}/studies/{{study_id}}/findings/{{insight_id}}/clip/confirm")
async def confirm_usability_clip(
    project_id: UUID,
    study_id: UUID,
    insight_id: UUID,
    payload: ClipConfirm,
    ctx: ScopeContext = Depends(require_permission("data:write")),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Make the upload the insight's clip. The previous clip goes unless the
    report still shows it."""
    study = await _study(db, await get_project(db, project_id, ctx), study_id)
    insight = await _insight(db, study, insight_id, lock=True)
    content_type, size = await _verify(insight, CLIP, payload)
    previous = insight.clip_key
    insight.clip_key = payload.key
    insight.clip_name = sanitise_filename(payload.filename)
    insight.clip_type = content_type
    insight.clip_size = size
    await db.flush()
    if previous and previous != payload.key:
        await _release(db, study, {previous})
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
        await _release(db, study, {previous})
    out = await _listing(db, study)
    await db.commit()
    return out


@router.post(f"{BASE}/studies/{{study_id}}/findings/{{insight_id}}/screenshots")
async def request_usability_screenshot_upload(
    project_id: UUID,
    study_id: UUID,
    insight_id: UUID,
    payload: ClipRequest,
    ctx: ScopeContext = Depends(require_permission("data:write")),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    study = await _study(db, await get_project(db, project_id, ctx), study_id)
    insight = await _insight(db, study, insight_id)
    if len(insight.screenshots or []) >= MAX_SCREENSHOTS:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"An insight can have at most {MAX_SCREENSHOTS} screenshots",
        )
    return _ticket(insight, SCREENSHOT, payload)


@router.post(f"{BASE}/studies/{{study_id}}/findings/{{insight_id}}/screenshots/confirm")
async def confirm_usability_screenshot(
    project_id: UUID,
    study_id: UUID,
    insight_id: UUID,
    payload: ClipConfirm,
    ctx: ScopeContext = Depends(require_permission("data:write")),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Add the upload to the insight's screenshots, after any it already has."""
    study = await _study(db, await get_project(db, project_id, ctx), study_id)
    insight = await _insight(db, study, insight_id, lock=True)
    shots = list(insight.screenshots or [])
    if any(s["key"] == payload.key for s in shots):
        return await _listing(db, study)
    if len(shots) >= MAX_SCREENSHOTS:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"An insight can have at most {MAX_SCREENSHOTS} screenshots",
        )
    content_type, size = await _verify(insight, SCREENSHOT, payload)
    shots.append(
        {"id": str(uuid4()), "key": payload.key, "name": sanitise_filename(payload.filename),
         "type": content_type, "size": size}
    )
    insight.screenshots = shots
    await db.flush()
    out = await _listing(db, study)
    await db.commit()
    return out


@router.delete(f"{BASE}/studies/{{study_id}}/findings/{{insight_id}}/screenshots/{{screenshot_id}}")
async def remove_usability_screenshot(
    project_id: UUID,
    study_id: UUID,
    insight_id: UUID,
    screenshot_id: str,
    ctx: ScopeContext = Depends(require_permission("data:write")),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    study = await _study(db, await get_project(db, project_id, ctx), study_id)
    insight = await _insight(db, study, insight_id, lock=True)
    gone = {s["key"] for s in insight.screenshots or [] if s["id"] == screenshot_id}
    insight.screenshots = [s for s in insight.screenshots or [] if s["id"] != screenshot_id]
    await db.flush()
    await _release(db, study, gone)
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
    before = _report_keys(study.report)
    study.report = _build_report(study, await _insights(db, study), await _rows(db, study))
    study.report_published_at = utc_now()
    if not study.report_token:
        study.report_token = secrets.token_urlsafe(32)
    await db.flush()
    await _release(db, study, before)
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
    await _release(db, study, before)
    out = await _listing(db, study)
    await db.commit()
    return out


async def release_study_clips(db: AsyncSession, study: Study) -> None:
    """Every media object a study holds, for when the study is deleted."""
    if not get_settings().documents_bucket:
        return
    keys = set().union(*(_keys(i) for i in await _rows(db, study))) | _report_keys(study.report)
    for key in keys:
        await storage.delete_object(key)


# ── the public report: no sign-in, the token is the proof ───────────────────


def _signed(media: dict[str, Any]) -> dict[str, Any]:
    return {"name": media["name"], "type": media["type"], "url": _media_url(media["key"], media["name"], media["type"])}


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
                "clip": _signed(item["clip"]) if item.get("clip") else None,
                "screenshots": [_signed(s) for s in item.get("screenshots", [])],
            }
            for item in report.get("insights", [])
        ],
    }
    await db.commit()
    return out

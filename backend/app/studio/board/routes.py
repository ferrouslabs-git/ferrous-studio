"""Board routes, mounted at /projects/{project_id}/board/... (studio router
already carries the /studio prefix, so the full path is
/api/studio/projects/{project_id}/board/...).

Every route resolves its project via ``get_project``, never
``get_writable_project``: a locked design version must not freeze the live
board (see test_lock_coverage.py's EXEMPT list, and this module's entries in
it). ``copy_project`` (versioning.py) must never learn the board exists --
it doesn't, since the board keys on (account_id, lineage_id), not
project_id, so nothing about it is in what versioning copies.
"""
import datetime as dt
import re
from typing import Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import and_, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.database import get_db
from app.auth.models.membership import Membership
from app.auth.models.user import User
from app.auth.security import require_any_permission
from .agents import maybe_wake_agent, sync_agent_status
from app.auth.security.scope_context import ScopeContext
from app.config import get_settings

from .. import slack_client, slack_notify, storage
from ..common import get_project, require_any_studio_permission, require_studio_permission as require_permission
from ..documents import ALLOWED_TYPES, EXTRA_TYPES, MAGIC_BYTES, _not_configured, sanitise_filename
from ..models import Project, utc_now
from . import mentions, service
from .statuses import ship_transition
from .models import (
    Agent,
    ApprovalRequest,
    Attachment,
    Board,
    BoardToken,
    Comment,
    Doc,
    Environment,
    Epic,
    Event,
    Feature,
    Feedback,
    MaintenanceContract,
    Release,
    Requirement,
    Sprint,
    remember_board_key,
)
from .schemas import (
    AgentRead,
    AssigneeRead,
    BoardTeam,
    AttachmentDownload,
    AttachmentEntityType,
    AttachmentRead,
    AttachmentUploadRequest,
    AttachmentUploadTicket,
    ApprovalCreate,
    ApprovalRead,
    BoardSummary,
    BurndownRead,
    CommentCreate,
    CommentRead,
    CommentUpdate,
    DocCreate,
    DocRead,
    DocUpdate,
    EntityType,
    BoardKeyRead,
    BoardKeyWrite,
    EnvironmentCreate,
    EnvironmentOrder,
    EnvironmentRead,
    EnvironmentWrite,
    EpicCreate,
    EpicProgress,
    EpicRead,
    EpicSummary,
    EpicUpdate,
    EventRead,
    FeatureCreate,
    FeatureRead,
    FeatureUpdate,
    FeedbackCreate,
    FeedbackRead,
    FeedbackSeverity,
    FeedbackUpdate,
    MaintenanceContractCreate,
    MaintenanceContractRead,
    MaintenanceContractUpdate,
    ReleaseCreate,
    ReleaseRead,
    ReleaseUpdate,
    RequirementCreate,
    RequirementRead,
    RequirementUpdate,
    SprintActivityRead,
    SprintCreate,
    SprintQuestion,
    SprintQuestionRequirement,
    SprintRead,
    SprintUpdate,
    SprintUpdateResult,
)

router = APIRouter()

PRESIGN_TTL_SECONDS = 900


async def _board(db: AsyncSession, project: Project, ctx: ScopeContext) -> Board:
    board = await service.get_or_create_board(db, project)
    # A board token is scoped to exactly one board at mint time
    # (ctx.board_id, set only on that path -- see auth.py); refuse it
    # against any other, the same way a Cognito session is already
    # confined to its own account by RLS.
    if ctx.board_id is not None and ctx.board_id != board.id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Board token is not valid for this project")
    return board


# ── Event detail helpers ─────────────────────────────────────────────────
#
# Ported from software-management's _clip/_diff (store.py): every update
# route snapshots the fields worth a feed entry before and after, and writes
# ``<kind>.updated`` with ``{field: {"from", "to"}}`` for whatever changed.
# Values are clipped to 80 characters so a rewritten description does not
# store two copies of itself in the feed.


def _jsonable(value):
    if isinstance(value, UUID):
        return str(value)
    if isinstance(value, dt.date):  # datetime is a date too
        return value.isoformat()
    return value


def _clip(value):
    """Scalars pass through untouched (None stays null, numbers stay
    numbers -- a client reads them back as such); anything else is
    stringified and clipped with an ellipsis."""
    if value is None or isinstance(value, (bool, int, float)):
        return value
    text = str(value)
    return text[:80] + "…" if len(text) > 80 else text


def _diff(before: dict, after: dict, fields: tuple[str, ...]) -> dict:
    out = {}
    for f in fields:
        if before.get(f) != after.get(f):
            out[f] = {"from": _clip(_jsonable(before.get(f))), "to": _clip(_jsonable(after.get(f)))}
    return out


def _snapshot(obj, fields: tuple[str, ...]) -> dict:
    return {f: getattr(obj, f) for f in fields}


_RELEASE_EVENT_FIELDS = ("title", "description", "status")
# No "status": an epic's is derived from its requirements, so a change to it
# is already an event on the requirement that moved.
_EPIC_EVENT_FIELDS = ("title", "summary", "release_id", "assignee_id")
_FEATURE_EVENT_FIELDS = ("title", "assignee_id")
_SPRINT_EVENT_FIELDS = ("name", "goal", "start_date", "end_date", "status", "release_id", "capacity_hours")
# blocked_from is bookkeeping (derived from the status transition) and
# excluded, as SMA excludes it. "status" must stay: service.sprint_burndown
# reconstructs status history from detail["status"]["to"].
_REQUIREMENT_EVENT_FIELDS = (
    "title", "body", "epic_id", "feature_id", "status", "priority", "assignee_id",
    "release_id", "sprint_id", "queue_position", "estimate_hours",
)
_DOC_EVENT_FIELDS = ("title", "body", "tags", "epic_id")


async def _requirement_read(db: AsyncSession, board: Board, r: Requirement) -> RequirementRead:
    [extra] = await service.annotate_effective(db, board.id, [r])
    return RequirementRead.model_validate({**RequirementRead.model_validate(r).model_dump(), **extra})


_EMPTY_PROGRESS = service.progress_rollup([])


async def _release_reads(db: AsyncSession, board: Board, releases: list[Release]) -> list[ReleaseRead]:
    """Batched, not one query per release -- see service.release_dates_map /
    release_progress_map."""
    dates = await service.release_dates_map(db, board.id)
    progress = await service.release_progress_map(db, board.id)
    return [
        ReleaseRead(
            id=r.id,
            human_id=r.human_id,
            title=r.title,
            description=r.description,
            status=r.status,
            shipped_at=r.shipped_at,
            created_at=r.created_at,
            updated_at=r.updated_at,
            date=dates.get(r.id),
            progress=progress.get(r.id, _EMPTY_PROGRESS),
        )
        for r in releases
    ]


async def _release_read(db: AsyncSession, board: Board, r: Release) -> ReleaseRead:
    [read] = await _release_reads(db, board, [r])
    return read


# An epic's and a feature's status is rolled up from their requirements
# (service.work_status_maps), never stored, so every route that returns one
# has to attach it on the way out. Batched per response: one pair of queries
# whether the response holds one epic or forty.


async def _epic_reads(db: AsyncSession, board: Board, epics: list[Epic]) -> list[EpicRead]:
    # Built field by field, not model_validate(e): ``status`` is not an
    # attribute of the row at all, and from_attributes would fail on it.
    _, epic_status = await service.work_status_maps(db, board.id)
    return [
        EpicRead(
            id=e.id,
            human_id=e.human_id,
            title=e.title,
            summary=e.summary,
            status=epic_status.get(e.id, "NotStarted"),
            release_id=e.release_id,
            assignee_id=e.assignee_id,
            created_at=e.created_at,
            updated_at=e.updated_at,
        )
        for e in epics
    ]


async def _epic_read(db: AsyncSession, board: Board, epic: Epic) -> EpicRead:
    [read] = await _epic_reads(db, board, [epic])
    return read


async def _feature_reads(db: AsyncSession, board: Board, features: list[Feature]) -> list[FeatureRead]:
    feature_status, _ = await service.work_status_maps(db, board.id)
    return [
        FeatureRead(
            id=f.id,
            human_id=f.human_id,
            epic_id=f.epic_id,
            title=f.title,
            status=feature_status.get(f.id, "NotStarted"),
            assignee_id=f.assignee_id,
            created_at=f.created_at,
            updated_at=f.updated_at,
        )
        for f in features
    ]


async def _feature_read(db: AsyncSession, board: Board, feature: Feature) -> FeatureRead:
    [read] = await _feature_reads(db, board, [feature])
    return read


# ── Releases ─────────────────────────────────────────────────────────────


@router.get("/projects/{project_id}/board/releases", response_model=list[ReleaseRead])
async def list_releases(
    project_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:read")),
    db: AsyncSession = Depends(get_db),
) -> list[ReleaseRead]:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    result = await db.execute(
        select(Release)
        .where(Release.board_id == board.id, Release.deleted_at.is_(None))
        .order_by(Release.seq)
    )
    return await _release_reads(db, board, list(result.scalars().all()))


@router.post("/projects/{project_id}/board/releases", response_model=ReleaseRead, status_code=status.HTTP_201_CREATED)
async def create_release(
    project_id: UUID,
    payload: ReleaseCreate,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> ReleaseRead:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    seq = await service._next_seq(db, board, "release_seq")
    release = Release(board_id=board.id, account_id=board.account_id, seq=seq, **payload.model_dump())
    db.add(release)
    await db.flush()
    await service.write_event(
        db, board, ctx.user_id, "release.created", "release", release.id, {"title": release.title}
    )
    await _apply_ship_transition(db, board, ctx, release, None)
    await db.commit()
    await db.refresh(release)
    return await _release_read(db, board, release)


async def _apply_ship_transition(
    db: AsyncSession, board: Board, ctx: ScopeContext, release: Release, before_status: str | None
) -> None:
    """Keep ``shipped_at`` in step with the status and log the move. The
    event carries from/to so the feed can say where the release went."""
    move = ship_transition(before_status, release.status)
    if move is None:
        return
    release.shipped_at = utc_now() if move == "shipped" else None
    await service.write_event(
        db, board, ctx.user_id, f"release.{move}", "release", release.id,
        {"title": release.title, "from": before_status, "to": release.status},
    )


async def _get_release(db: AsyncSession, board: Board, release_id: UUID) -> Release:
    release = (
        await db.execute(
            select(Release).where(
                Release.id == release_id, Release.board_id == board.id, Release.deleted_at.is_(None)
            )
        )
    ).scalar_one_or_none()
    if release is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Release not found")
    return release


@router.get("/projects/{project_id}/board/releases/{release_id}", response_model=ReleaseRead)
async def get_release(
    project_id: UUID,
    release_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:read")),
    db: AsyncSession = Depends(get_db),
) -> ReleaseRead:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    release = await _get_release(db, board, release_id)
    return await _release_read(db, board, release)


@router.patch("/projects/{project_id}/board/releases/{release_id}", response_model=ReleaseRead)
async def update_release(
    project_id: UUID,
    release_id: UUID,
    payload: ReleaseUpdate,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> ReleaseRead:
    """Status moves freely in any direction -- nothing here refuses a step
    back, and a release may be marked live with known gaps. The one side
    effect is ``shipped_at``, which follows the status: set when the release
    lands on "DeployedToLive", cleared when it moves off again (2026-12-01;
    it used to stick, so a release moved back still read as shipped)."""
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    release = await _get_release(db, board, release_id)
    data = payload.model_dump(exclude_unset=True)
    before = _snapshot(release, _RELEASE_EVENT_FIELDS)
    for field, value in data.items():
        setattr(release, field, value)
    changes = _diff(before, _snapshot(release, _RELEASE_EVENT_FIELDS), _RELEASE_EVENT_FIELDS)
    # A move onto or off Live is logged once, as shipped/un-shipped, rather
    # than also as a plain status edit.
    if ship_transition(before["status"], release.status):
        changes.pop("status", None)
    if changes:
        await service.write_event(db, board, ctx.user_id, "release.updated", "release", release.id, changes)
    await _apply_ship_transition(db, board, ctx, release, before["status"])
    release.updated_at = utc_now()
    await db.commit()
    await db.refresh(release)
    return await _release_read(db, board, release)


@router.delete("/projects/{project_id}/board/releases/{release_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_release(
    project_id: UUID,
    release_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> None:
    """Soft delete. Epics/requirements/sprints tagged to this release get
    release_id explicitly unlinked -- the FK's ON DELETE SET NULL never
    fires now, since the row is never really deleted. Its own comments/
    attachments cascade to soft-deleted, same principle as delete_epic.
    Ported deletion semantics, software-management store.py's
    delete_release."""
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    release = await _get_release(db, board, release_id)
    now = utc_now()
    for model in (Epic, Requirement, Sprint):
        await db.execute(
            model.__table__.update()
            .where(model.board_id == board.id, model.release_id == release.id)
            .values(release_id=None, updated_at=now)
        )
    await db.execute(
        Comment.__table__.update()
        .where(Comment.board_id == board.id, Comment.entity_id == release.id)
        .values(deleted_at=now)
    )
    await db.execute(
        Attachment.__table__.update()
        .where(Attachment.board_id == board.id, Attachment.entity_id == release.id)
        .values(deleted_at=now)
    )
    release.deleted_at = now
    await service.write_event(
        db, board, ctx.user_id, "release.deleted", "release", release.id, {"title": release.title}
    )
    await db.commit()


# ── Epics ────────────────────────────────────────────────────────────────


async def _get_epic(db: AsyncSession, board: Board, epic_id: UUID) -> Epic:
    epic = (
        await db.execute(
            select(Epic).where(Epic.id == epic_id, Epic.board_id == board.id, Epic.deleted_at.is_(None))
        )
    ).scalar_one_or_none()
    if epic is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Epic not found")
    return epic


@router.get("/projects/{project_id}/board/epics", response_model=list[EpicRead])
async def list_epics(
    project_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:read")),
    db: AsyncSession = Depends(get_db),
) -> list[EpicRead]:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    result = await db.execute(
        select(Epic).where(Epic.board_id == board.id, Epic.deleted_at.is_(None)).order_by(Epic.seq)
    )
    return await _epic_reads(db, board, list(result.scalars().all()))


@router.get("/projects/{project_id}/board/summary", response_model=BoardSummary)
async def get_board_summary(
    project_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:read")),
    db: AsyncSession = Depends(get_db),
) -> BoardSummary:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    summary = await service.board_summary(db, board)
    reads = await _epic_reads(db, board, [e["epic"] for e in summary["epics"]])
    return BoardSummary(
        epics=[
            EpicSummary(epic=read, progress=EpicProgress(**e["progress"]))
            for read, e in zip(reads, summary["epics"])
        ],
        status_counts=summary["status_counts"],
    )


async def create_epic_content(db: AsyncSession, project: Project, ctx: ScopeContext, payload: EpicCreate) -> Epic:
    """Everything create_epic's route does, minus commit -- shared with the
    Project Agent chatbot's create_epic tool (project_agent.py), which
    needs this to land in the same transaction as the rest of a chat turn
    rather than committing on its own partway through."""
    board = await _board(db, project, ctx)
    if payload.release_id is not None:
        await _get_release(db, board, payload.release_id)
    await _validate_assignee(db, board, payload.assignee_id)
    seq = await service._next_seq(db, board, "epic_seq")
    epic = Epic(board_id=board.id, account_id=board.account_id, seq=seq, **payload.model_dump())
    db.add(epic)
    await db.flush()
    await service.write_event(db, board, ctx.user_id, "epic.created", "epic", epic.id, {"title": epic.title})
    return epic


@router.post("/projects/{project_id}/board/epics", response_model=EpicRead, status_code=status.HTTP_201_CREATED)
async def create_epic(
    project_id: UUID,
    payload: EpicCreate,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> EpicRead:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    epic = await create_epic_content(db, project, ctx, payload)
    await db.commit()
    await db.refresh(epic)
    return await _epic_read(db, board, epic)


@router.get("/projects/{project_id}/board/epics/{epic_id}", response_model=EpicRead)
async def get_epic(
    project_id: UUID,
    epic_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:read")),
    db: AsyncSession = Depends(get_db),
) -> EpicRead:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    return await _epic_read(db, board, await _get_epic(db, board, epic_id))


@router.patch("/projects/{project_id}/board/epics/{epic_id}", response_model=EpicRead)
async def update_epic(
    project_id: UUID,
    epic_id: UUID,
    payload: EpicUpdate,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> EpicRead:
    """No status here: an epic's is rolled up from its requirements. Moving
    an epic on is therefore done by moving the work under it, which is the
    point -- the old hand-advanced lifecycle could claim "Done" over
    unfinished requirements, and needed a 409 guard to stop it."""
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    epic = await _get_epic(db, board, epic_id)
    data = payload.model_dump(exclude_unset=True)
    before = _snapshot(epic, _EPIC_EVENT_FIELDS)
    clear_release = data.pop("clear_release", False)
    clear_assignee = data.pop("clear_assignee", False)
    if clear_release:
        epic.release_id = None
    elif data.get("release_id") is not None:
        await _get_release(db, board, data["release_id"])
    if clear_assignee:
        epic.assignee_id = None
    else:
        await _validate_assignee(db, board, data.get("assignee_id"))
    # A null id is how an older client says "leave it alone"; clearing is
    # the explicit clear_ flag above, as it is for every other link here.
    for field, value in data.items():
        if field in ("release_id", "assignee_id") and value is None:
            continue
        setattr(epic, field, value)
    epic.updated_at = utc_now()
    changes = _diff(before, _snapshot(epic, _EPIC_EVENT_FIELDS), _EPIC_EVENT_FIELDS)
    if changes:
        await service.write_event(db, board, ctx.user_id, "epic.updated", "epic", epic.id, changes)
    await db.commit()
    await db.refresh(epic)
    return await _epic_read(db, board, epic)


@router.delete("/projects/{project_id}/board/epics/{epic_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_epic(
    project_id: UUID,
    epic_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> None:
    """Soft delete, cascading to its features (also soft-deleted -- the FK's
    ON DELETE CASCADE never fires now that epics are never really deleted,
    this replaces it explicitly). Requirements under it or its features are
    only unlinked, never deleted -- they carry real workflow state. Comments
    and attachments on the epic and its features cascade to soft-deleted
    too, since those belong to the thing that's gone; a requirement's own
    comments/attachments are untouched, since the requirement isn't going
    anywhere. Ported deletion semantics, software-management store.py's
    delete_epic."""
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    epic = await _get_epic(db, board, epic_id)
    feature_ids = list(
        (await db.execute(select(Feature.id).where(Feature.epic_id == epic.id, Feature.deleted_at.is_(None))))
        .scalars().all()
    )
    requirements = (
        await db.execute(
            select(Requirement).where(
                Requirement.board_id == board.id,
                (Requirement.epic_id == epic.id) | (Requirement.feature_id.in_(feature_ids)),
            )
        )
    ).scalars().all()
    for r in requirements:
        if r.epic_id == epic.id:
            r.epic_id = None
        if r.feature_id in feature_ids:
            r.feature_id = None
        r.updated_at = utc_now()
    now = utc_now()
    # Docs are content a human could regret losing, so they follow the
    # requirements rule (unfile, never delete) rather than cascading like
    # features -- they become "unfiled" and show on the Overview.
    unfiled = await db.execute(
        Doc.__table__.update()
        .where(Doc.board_id == board.id, Doc.epic_id == epic.id, Doc.deleted_at.is_(None))
        .values(epic_id=None, updated_at=now)
    )
    doomed_entity_ids = [epic.id, *feature_ids]
    if doomed_entity_ids:
        await db.execute(
            Comment.__table__.update()
            .where(Comment.board_id == board.id, Comment.entity_id.in_(doomed_entity_ids))
            .values(deleted_at=now)
        )
        await db.execute(
            Attachment.__table__.update()
            .where(Attachment.board_id == board.id, Attachment.entity_id.in_(doomed_entity_ids))
            .values(deleted_at=now)
        )
    if feature_ids:
        await db.execute(
            Feature.__table__.update().where(Feature.id.in_(feature_ids)).values(deleted_at=now)
        )
    epic.deleted_at = now
    await service.write_event(
        db, board, ctx.user_id, "epic.deleted", "epic", epic.id,
        {
            "title": epic.title,
            "features": len(feature_ids),
            "unlinked_requirements": len(requirements),
            "unfiled_docs": unfiled.rowcount,
        },
    )
    await db.commit()


# ── Features ─────────────────────────────────────────────────────────────


async def _get_feature(db: AsyncSession, board: Board, feature_id: UUID) -> Feature:
    feature = (
        await db.execute(
            select(Feature).where(
                Feature.id == feature_id, Feature.board_id == board.id, Feature.deleted_at.is_(None)
            )
        )
    ).scalar_one_or_none()
    if feature is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Feature not found")
    return feature


@router.get("/projects/{project_id}/board/features", response_model=list[FeatureRead])
async def list_features(
    project_id: UUID,
    epic_id: UUID | None = Query(None),
    ctx: ScopeContext = Depends(require_permission("board:read")),
    db: AsyncSession = Depends(get_db),
) -> list[FeatureRead]:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    stmt = select(Feature).where(Feature.board_id == board.id, Feature.deleted_at.is_(None))
    if epic_id is not None:
        stmt = stmt.where(Feature.epic_id == epic_id)
    result = await db.execute(stmt.order_by(Feature.seq))
    return await _feature_reads(db, board, list(result.scalars().all()))


async def create_feature_content(db: AsyncSession, project: Project, ctx: ScopeContext, payload: FeatureCreate) -> Feature:
    """Everything create_feature's route does, minus commit -- same shape as
    create_epic_content/create_requirement_content, shared with the Project
    Agent chatbot's create_feature tool."""
    board = await _board(db, project, ctx)
    await _get_epic(db, board, payload.epic_id)
    await _validate_assignee(db, board, payload.assignee_id)
    seq = await service._next_seq(db, board, "feature_seq")
    feature = Feature(board_id=board.id, account_id=board.account_id, seq=seq, **payload.model_dump())
    db.add(feature)
    await db.flush()
    await service.write_event(
        db, board, ctx.user_id, "feature.created", "feature", feature.id, {"title": feature.title}
    )
    return feature


@router.post("/projects/{project_id}/board/features", response_model=FeatureRead, status_code=status.HTTP_201_CREATED)
async def create_feature(
    project_id: UUID,
    payload: FeatureCreate,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> FeatureRead:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    feature = await create_feature_content(db, project, ctx, payload)
    await db.commit()
    await db.refresh(feature)
    return await _feature_read(db, board, feature)


@router.get("/projects/{project_id}/board/features/{feature_id}", response_model=FeatureRead)
async def get_feature(
    project_id: UUID,
    feature_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:read")),
    db: AsyncSession = Depends(get_db),
) -> FeatureRead:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    return await _feature_read(db, board, await _get_feature(db, board, feature_id))


@router.patch("/projects/{project_id}/board/features/{feature_id}", response_model=FeatureRead)
async def update_feature(
    project_id: UUID,
    feature_id: UUID,
    payload: FeatureUpdate,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> FeatureRead:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    feature = await _get_feature(db, board, feature_id)
    before = _snapshot(feature, _FEATURE_EVENT_FIELDS)
    feature.title = payload.title
    if payload.clear_assignee:
        feature.assignee_id = None
    elif payload.assignee_id is not None:
        await _validate_assignee(db, board, payload.assignee_id)
        feature.assignee_id = payload.assignee_id
    feature.updated_at = utc_now()
    changes = _diff(before, _snapshot(feature, _FEATURE_EVENT_FIELDS), _FEATURE_EVENT_FIELDS)
    if changes:
        await service.write_event(db, board, ctx.user_id, "feature.updated", "feature", feature.id, changes)
    await db.commit()
    await db.refresh(feature)
    return await _feature_read(db, board, feature)


@router.delete("/projects/{project_id}/board/features/{feature_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_feature(
    project_id: UUID,
    feature_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> None:
    """Soft delete, taking its requirements with it (FS-REQ-99): every
    requirement under the feature, live or archived, is soft-deleted as
    delete_requirement does, with its comments/attachments. Unlike
    delete_epic, which only unlinks -- an epic is a theme, a feature is the
    unit of work its requirements make up. Each requirement gets its own
    requirement.deleted event so its history says where it went."""
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    feature = await _get_feature(db, board, feature_id)
    requirements = (
        await db.execute(
            select(Requirement).where(
                Requirement.board_id == board.id,
                Requirement.feature_id == feature.id,
                Requirement.deleted_at.is_(None),
            )
        )
    ).scalars().all()
    now = utc_now()
    doomed_entity_ids = [feature.id, *(r.id for r in requirements)]
    await db.execute(
        Comment.__table__.update()
        .where(Comment.board_id == board.id, Comment.entity_id.in_(doomed_entity_ids))
        .values(deleted_at=now)
    )
    await db.execute(
        Attachment.__table__.update()
        .where(Attachment.board_id == board.id, Attachment.entity_id.in_(doomed_entity_ids))
        .values(deleted_at=now)
    )
    for r in requirements:
        r.deleted_at = now
        await service.write_event(
            db, board, ctx.user_id, "requirement.deleted", "requirement", r.id,
            {"title": r.title, "with_feature": feature.human_id},
        )
    feature.deleted_at = now
    await service.write_event(
        db, board, ctx.user_id, "feature.deleted", "feature", feature.id,
        {"title": feature.title, "deleted_requirements": len(requirements)},
    )
    await db.commit()


# ── Sprints ──────────────────────────────────────────────────────────────


async def _sprint_release(db: AsyncSession, board: Board, release_id: UUID) -> Release:
    """A sprint's release is part of the request body, so an unknown one is
    a 422 (the payload is wrong), not the 404 _get_release raises for a
    release addressed in the URL."""
    try:
        return await _get_release(db, board, release_id)
    except HTTPException as e:
        if e.status_code != status.HTTP_404_NOT_FOUND:
            raise
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=f"release {release_id} not found"
        )


async def _get_sprint(db: AsyncSession, board: Board, sprint_id: UUID) -> Sprint:
    sprint = (
        await db.execute(
            select(Sprint).where(
                Sprint.id == sprint_id, Sprint.board_id == board.id, Sprint.deleted_at.is_(None)
            )
        )
    ).scalar_one_or_none()
    if sprint is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Sprint not found")
    return sprint


@router.get("/projects/{project_id}/board/sprints", response_model=list[SprintRead])
async def list_sprints(
    project_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:read")),
    db: AsyncSession = Depends(get_db),
) -> list[Sprint]:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    result = await db.execute(
        select(Sprint).where(Sprint.board_id == board.id, Sprint.deleted_at.is_(None)).order_by(Sprint.seq)
    )
    return list(result.scalars().all())


@router.post("/projects/{project_id}/board/sprints", response_model=SprintRead, status_code=status.HTTP_201_CREATED)
async def create_sprint(
    project_id: UUID,
    payload: SprintCreate,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> Sprint:
    """A sprint must belong to a release -- SprintCreate refuses a payload
    without one (422), and the release itself has to exist on this board."""
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    await _sprint_release(db, board, payload.release_id)
    seq = await service._next_seq(db, board, "sprint_seq")
    sprint = Sprint(board_id=board.id, account_id=board.account_id, seq=seq, **payload.model_dump())
    db.add(sprint)
    await db.flush()
    await service.write_event(db, board, ctx.user_id, "sprint.created", "sprint", sprint.id, {"name": sprint.name})
    await db.commit()
    await db.refresh(sprint)
    return sprint


@router.get("/projects/{project_id}/board/sprints/{sprint_id}", response_model=SprintRead)
async def get_sprint(
    project_id: UUID,
    sprint_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:read")),
    db: AsyncSession = Depends(get_db),
) -> Sprint:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    return await _get_sprint(db, board, sprint_id)


@router.patch("/projects/{project_id}/board/sprints/{sprint_id}", response_model=SprintUpdateResult)
async def update_sprint(
    project_id: UUID,
    sprint_id: UUID,
    payload: SprintUpdate,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> SprintUpdateResult:
    """A sprint may move between releases but never leave one: clearing the
    release (``clear_release`` or an explicit null ``release_id``) is a 422.

    ``status`` is a free label with no side effects at all -- any of
    DELIVERY_STATUSES, in any order, forwards or back. ``closed`` is the
    control that does something: closing returns the sprint's unfinished
    work to the backlog (service.close_sprint) and the ``sprint.updated``
    event carries that count as ``returned_to_backlog`` (ported from
    software-management's update_sprint); reopening only clears the flag,
    since the work it let go is now filed elsewhere and pulling it back
    would overwrite whatever was decided since.

    Several sprints may be open at once, and reopening one wakes its agents
    -- agents work any sprint that is not closed."""
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    sprint = await _get_sprint(db, board, sprint_id)
    data = payload.model_dump(exclude_unset=True)
    if data.pop("clear_release", False) or ("release_id" in data and data["release_id"] is None):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="a sprint must belong to a release"
        )
    if data.get("release_id") is not None:
        await _sprint_release(db, board, data["release_id"])
    before = _snapshot(sprint, _SPRINT_EVENT_FIELDS)
    was_closed = sprint.closed_at is not None
    closed = data.pop("closed", None)
    returned = 0
    if closed is True and not was_closed:
        returned = await service.close_sprint(db, board, sprint)
    for field, value in data.items():
        setattr(sprint, field, value)
    if closed is True:
        sprint.closed_at = sprint.closed_at or utc_now()
    elif closed is False:
        sprint.closed_at = None
    sprint.updated_at = utc_now()
    changes = _diff(before, _snapshot(sprint, _SPRINT_EVENT_FIELDS), _SPRINT_EVENT_FIELDS)
    if closed is not None and closed is not was_closed:
        changes["closed"] = {"from": was_closed, "to": closed}
    if changes:
        if returned > 0:
            changes["returned_to_backlog"] = returned
        await service.write_event(db, board, ctx.user_id, "sprint.updated", "sprint", sprint.id, changes)
    if closed is False and was_closed:
        # Reopening is what puts the sprint back in front of its agents.
        await maybe_wake_agent(db, board, sprint.id)
    await db.commit()
    await db.refresh(sprint)
    return SprintUpdateResult(sprint=sprint, returned_to_backlog=returned)


@router.delete("/projects/{project_id}/board/sprints/{sprint_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_sprint(
    project_id: UUID,
    sprint_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> None:
    """Soft delete. Every requirement in the sprint -- done or not, unlike
    completing it -- goes back to the backlog (sprint_id and queue_position
    -> NULL), same deletion principle as releases/epics/features: a sprint
    is filing, requirements carry the real content. Agents assigned to it
    are unassigned too, or they would sit idle forever pointing at a sprint
    nobody can see. Its own comments cascade to soft-deleted. Ported
    deletion semantics, software-management store.py's delete_sprint."""
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    sprint = await _get_sprint(db, board, sprint_id)
    now = utc_now()
    requirements = (
        await db.execute(
            select(Requirement).where(
                Requirement.board_id == board.id,
                Requirement.sprint_id == sprint.id,
                Requirement.deleted_at.is_(None),
            )
        )
    ).scalars().all()
    for r in requirements:
        r.sprint_id = None
        r.queue_position = None
        r.updated_at = now
        await service.record_sprint_history(db, board, r)
    await db.execute(
        Agent.__table__.update()
        .where(Agent.board_id == board.id, Agent.sprint_id == sprint.id)
        .values(sprint_id=None, updated_at=now)
    )
    await db.execute(
        Comment.__table__.update()
        .where(Comment.board_id == board.id, Comment.entity_id == sprint.id)
        .values(deleted_at=now)
    )
    # Its own files too, since sprints carry them (FS-REQ-78).
    await db.execute(
        Attachment.__table__.update()
        .where(Attachment.board_id == board.id, Attachment.entity_id == sprint.id, Attachment.deleted_at.is_(None))
        .values(deleted_at=now)
    )
    sprint.deleted_at = now
    await service.write_event(db, board, ctx.user_id, "sprint.deleted", "sprint", sprint.id, {"name": sprint.name})
    await db.commit()


@router.get("/projects/{project_id}/board/sprints/{sprint_id}/burndown", response_model=BurndownRead)
async def get_sprint_burndown(
    project_id: UUID,
    sprint_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:read")),
    db: AsyncSession = Depends(get_db),
) -> BurndownRead:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    sprint = await _get_sprint(db, board, sprint_id)
    data = await service.sprint_burndown(db, board, sprint)
    return BurndownRead(**data)


@router.get("/projects/{project_id}/board/sprints/{sprint_id}/activity", response_model=SprintActivityRead)
async def get_sprint_activity(
    project_id: UUID,
    sprint_id: UUID,
    limit: int = Query(100, ge=1, le=500),
    ctx: ScopeContext = Depends(require_permission("board:read")),
    db: AsyncSession = Depends(get_db),
) -> SprintActivityRead:
    """One read for the sprint board's poll -- see service.sprint_activity.
    Agents get the same lazy ECS status sync list_agents does, committed on
    this session (the RLS after_begin listener re-applies the scope
    variables, so the reads that follow stay scoped)."""
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    sprint = await _get_sprint(db, board, sprint_id)
    data = await service.sprint_activity(db, board, sprint, limit)
    for a in data["agents"]:
        await sync_agent_status(a)
    await db.commit()
    extras = await service.annotate_effective(db, board.id, data["requirements"])
    return SprintActivityRead(
        sprint=SprintRead.model_validate(data["sprint"]),
        requirements=[
            {**RequirementRead.model_validate(r).model_dump(), **extra}
            for r, extra in zip(data["requirements"], extras)
        ],
        agents=[AgentRead.model_validate(a) for a in data["agents"]],
        events=[EventRead.model_validate(e) for e in data["events"]],
        questions=[
            SprintQuestion(requirement=SprintQuestionRequirement.model_validate(r), comment=CommentRead.model_validate(c))
            for r, c in data["questions"]
        ],
    )


# ── Requirements ─────────────────────────────────────────────────────────


async def _get_requirement(
    db: AsyncSession, board: Board, requirement_id: UUID, *, archived: bool = False
) -> Requirement:
    """A requirement that is not deleted. An archived one is found only when
    ``archived`` says the caller can act on it (reading, restoring, deleting);
    anything else -- editing it, moving it -- is refused with a 409 that says
    to restore it first, rather than a 404 that would claim it is gone."""
    r = (
        await db.execute(
            select(Requirement).where(
                Requirement.id == requirement_id,
                Requirement.board_id == board.id,
                Requirement.deleted_at.is_(None),
            )
        )
    ).scalar_one_or_none()
    if r is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Requirement not found")
    if r.archived_at is not None and not archived:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"{r.human_id} is archived. Restore it first.",
        )
    return r


#: How an unnamed super admin is shown to a customer organisation.
SUPPORT_LABEL = slack_notify.SUPPORT_LABEL


def _super_admins_query():
    """Active super admins (platform admins): Ferrous Labs staff who may be
    assigned work on any organisation's board without being one of its
    members."""
    return select(User).where(
        User.is_platform_admin.is_(True),
        User.is_active.is_(True),
        User.suspended_at.is_(None),
        User.archived_at.is_(None),
    )


async def _validate_assignee(db: AsyncSession, board: Board, assignee_id: UUID | None) -> None:
    """An assignee must be an active member of the board's organisation, or
    an active super admin. Nothing in the schema can say that -- the FK only
    constrains "a user exists somewhere" -- so a typo'd or foreign id would
    otherwise be accepted and shown as a name nobody in the organisation
    recognises. Shared by requirements, features, epics and feedback, which
    all assign the same way and must refuse the same ids."""
    if assignee_id is None:
        return
    admin = (await db.execute(_super_admins_query().where(User.id == assignee_id))).scalar_one_or_none()
    if admin is not None:
        return
    member = (
        await db.execute(
            select(Membership).where(
                Membership.user_id == assignee_id,
                Membership.scope_type == "account",
                Membership.scope_id == board.account_id,
                Membership.status == "active",
            )
        )
    ).scalar_one_or_none()
    if member is None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="assignee_id is not a member of this organisation",
        )


@router.get("/projects/{project_id}/board/assignees", response_model=list[AssigneeRead])
async def list_assignees(
    project_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:read")),
    db: AsyncSession = Depends(get_db),
) -> list[AssigneeRead]:
    """Everyone work on this board can be assigned to: the organisation's
    active members, then the active super admins who are not already among
    them -- the same set _validate_assignee accepts."""
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    members = (
        await db.execute(
            select(User)
            .join(Membership, Membership.user_id == User.id)
            .where(
                Membership.scope_type == "account",
                Membership.scope_id == board.account_id,
                Membership.status == "active",
                User.is_active.is_(True),
            )
            .order_by(func.lower(func.coalesce(User.name, User.email)))
        )
    ).scalars().all()
    # A member is shown as the rest of their organisation already knows them;
    # a super admin only by name, never by email.
    out = [
        AssigneeRead(
            user_id=u.id,
            name=u.name or (SUPPORT_LABEL if u.is_platform_admin else u.email),
            super_admin=bool(u.is_platform_admin),
        )
        for u in members
    ]
    seen = {a.user_id for a in out}
    admins = (
        await db.execute(_super_admins_query().order_by(func.lower(func.coalesce(User.name, User.email))))
    ).scalars().all()
    out += [
        AssigneeRead(user_id=u.id, name=u.name or SUPPORT_LABEL, super_admin=True)
        for u in admins
        if u.id not in seen
    ]
    return out


async def _validate_requirement_refs(
    db: AsyncSession,
    board: Board,
    *,
    epic_id: UUID | None = None,
    feature_id: UUID | None = None,
    release_id: UUID | None = None,
    sprint_id: UUID | None = None,
    assignee_id: UUID | None = None,
) -> None:
    """A requirement's epic/feature/release/sprint/assignee must all belong
    to THIS board/organisation -- the columns themselves only constrain "a
    row exists somewhere in that table", not "in this project" or "in this
    account" (unlike create_epic_content's release_id check and
    create_feature_content's epic_id check, both already routed through
    _get_release/_get_epic). Without this, a requirement could silently
    link to another project's release/sprint/feature, or be assigned to a
    user with no membership in this organisation at all -- and a bad id
    would surface as a raw FK IntegrityError (500) rather than a clean
    404/422 the caller can act on. create_requirement_content and
    update_requirement both call this before writing anything.
    """
    feature = await _get_feature(db, board, feature_id) if feature_id is not None else None
    if epic_id is not None:
        await _get_epic(db, board, epic_id)
        if feature is not None and feature.epic_id != epic_id:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="epic_id does not match feature_id's own epic",
            )
    if release_id is not None:
        await _get_release(db, board, release_id)
    if sprint_id is not None:
        await _get_sprint(db, board, sprint_id)
    await _validate_assignee(db, board, assignee_id)


@router.get("/projects/{project_id}/board/requirements", response_model=list[RequirementRead])
async def list_requirements(
    project_id: UUID,
    status_filter: str | None = Query(None, alias="status"),
    epic_id: UUID | None = Query(None),
    feature_id: UUID | None = Query(None),
    sprint_id: UUID | None = Query(None),
    archived: Literal["exclude", "include", "only"] = Query("exclude"),
    ctx: ScopeContext = Depends(require_permission("board:read")),
    db: AsyncSession = Depends(get_db),
) -> list[dict]:
    """Live requirements by default (FS-REQ-79): every board page builds its
    roll-ups from this list, so an archived requirement must be asked for
    (``archived=include`` or ``archived=only``) to be seen at all."""
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    stmt = select(Requirement).where(Requirement.board_id == board.id, Requirement.deleted_at.is_(None))
    if archived == "exclude":
        stmt = stmt.where(Requirement.archived_at.is_(None))
    elif archived == "only":
        stmt = stmt.where(Requirement.archived_at.isnot(None))
    if status_filter is not None:
        stmt = stmt.where(Requirement.status == status_filter)
    if epic_id is not None:
        # Filter on the EFFECTIVE epic, mirroring service.effective_epic_id:
        # a requirement's own epic_id if set, else the epic of its feature.
        # Filtering on the literal column instead would hide a requirement
        # that hangs off a feature with its own epic left unset -- it would
        # exist, and be invisible on the only page that lists it.
        stmt = stmt.where(
            or_(
                Requirement.epic_id == epic_id,
                and_(
                    Requirement.epic_id.is_(None),
                    Requirement.feature_id.in_(
                        select(Feature.id).where(
                            Feature.board_id == board.id,
                            Feature.epic_id == epic_id,
                            Feature.deleted_at.is_(None),
                        )
                    ),
                ),
            )
        )
    if feature_id is not None:
        stmt = stmt.where(Requirement.feature_id == feature_id)
    if sprint_id is not None:
        stmt = stmt.where(Requirement.sprint_id == sprint_id)
    requirements = list((await db.execute(stmt.order_by(Requirement.seq))).scalars().all())
    extras = await service.annotate_effective(db, board.id, requirements)
    return [
        {**RequirementRead.model_validate(r).model_dump(), **extra}
        for r, extra in zip(requirements, extras)
    ]


async def create_requirement_content(
    db: AsyncSession, project: Project, ctx: ScopeContext, payload: RequirementCreate
) -> tuple[Board, Requirement]:
    """Everything create_requirement's route does, minus commit -- shared
    with the Project Agent chatbot's create_requirement tool
    (project_agent.py), for the same one-transaction-per-chat-turn reason
    as create_epic_content above. Returns the board too since the route
    needs it again for _requirement_read after commit."""
    board = await _board(db, project, ctx)
    await _validate_requirement_refs(
        db, board,
        epic_id=payload.epic_id, feature_id=payload.feature_id,
        release_id=payload.release_id, sprint_id=payload.sprint_id, assignee_id=payload.assignee_id,
    )
    seq = await service._next_seq(db, board, "requirement_seq")
    fields = payload.model_dump()
    # A requirement under a feature carries that feature's epic as its own
    # (already validated to agree if both were sent) -- screens read epic_id
    # directly, and one left NULL there reads as "no epic".
    if payload.feature_id is not None:
        fields["epic_id"] = (await _get_feature(db, board, payload.feature_id)).epic_id
    requirement = Requirement(board_id=board.id, account_id=board.account_id, seq=seq, **fields)
    db.add(requirement)
    await db.flush()
    # Initial sprint membership, even NULL/backlog -- see service.record_sprint_history.
    await service.record_sprint_history(db, board, requirement)
    created = {"title": requirement.title}
    if requirement.assignee_id is not None:
        created["assignee_id"] = str(requirement.assignee_id)
    await service.write_event(db, board, ctx.user_id, "requirement.created", "requirement", requirement.id, created)
    if requirement.sprint_id is not None:
        await maybe_wake_agent(db, board, requirement.sprint_id)
    return board, requirement


@router.post(
    "/projects/{project_id}/board/requirements", response_model=RequirementRead, status_code=status.HTTP_201_CREATED
)
async def create_requirement(
    project_id: UUID,
    payload: RequirementCreate,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> dict:
    project = await get_project(db, project_id, ctx)
    board, requirement = await create_requirement_content(db, project, ctx, payload)
    await db.commit()
    await db.refresh(requirement)
    return await _requirement_read(db, board, requirement)


@router.get("/projects/{project_id}/board/requirements/{requirement_id}", response_model=RequirementRead)
async def get_requirement(
    project_id: UUID,
    requirement_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:read")),
    db: AsyncSession = Depends(get_db),
) -> dict:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    requirement = await _get_requirement(db, board, requirement_id, archived=True)
    return await _requirement_read(db, board, requirement)


@router.patch("/projects/{project_id}/board/requirements/{requirement_id}", response_model=RequirementRead)
async def update_requirement(
    project_id: UUID,
    requirement_id: UUID,
    payload: RequirementUpdate,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> dict:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    requirement = await _get_requirement(db, board, requirement_id)

    before = _snapshot(requirement, _REQUIREMENT_EVENT_FIELDS)
    data = payload.model_dump(exclude_unset=True)
    for clear_field, target in (
        ("clear_epic", "epic_id"), ("clear_feature", "feature_id"),
        ("clear_assignee", "assignee_id"), ("clear_release", "release_id"), ("clear_sprint", "sprint_id"),
    ):
        if data.pop(clear_field, False):
            setattr(requirement, target, None)
            data.pop(target, None)

    # Validate against the real board before anything is applied -- must
    # run after the clear_ loop above, so requirement.epic_id/feature_id
    # already reflect this PATCH's clears when computing the resulting
    # epic/feature combination below.
    epic_or_feature_changing = "epic_id" in data or "feature_id" in data
    await _validate_requirement_refs(
        db, board,
        epic_id=(
            (data["epic_id"] if data.get("epic_id") is not None else requirement.epic_id)
            if epic_or_feature_changing else None
        ),
        feature_id=(
            (data["feature_id"] if data.get("feature_id") is not None else requirement.feature_id)
            if epic_or_feature_changing else None
        ),
        release_id=data.get("release_id"),
        sprint_id=data.get("sprint_id"),
        assignee_id=data.get("assignee_id"),
    )

    # Entering a sprint resets a stale InProgress/ToTest/Blocked back to
    # NotStarted -- ported invariant, software-management's
    # update_requirement: the sprint board is the work queue, and a
    # carried-over status would leave the item invisible there. Done stays
    # Done -- finished work moved into a sprint (to ship it under that
    # release, say) is still finished.
    entering_sprint = data.get("sprint_id") is not None and data["sprint_id"] != requirement.sprint_id
    if entering_sprint and before["status"] != "Done" and data.get("status", before["status"]) != "Done":
        data["status"] = "NotStarted"

    # Null is meaningful for estimate_hours and queue_position ("not
    # estimated", "not ordered"), so only the id fields skip it -- those
    # have clear_ flags.
    for field, value in data.items():
        if value is None and field in ("epic_id", "feature_id", "assignee_id", "release_id", "sprint_id"):
            continue
        setattr(requirement, field, value)

    # A requirement under a feature carries that feature's epic as its own
    # (see create_requirement_content). Validation above already refused an
    # epic that disagrees with the feature, so this only fills a gap --
    # including one a bare clear_epic just opened.
    if requirement.feature_id is not None and (epic_or_feature_changing or requirement.epic_id is None):
        requirement.epic_id = (await _get_feature(db, board, requirement.feature_id)).epic_id

    # A queue position is scoped to a sprint: leaving one (or changing
    # sprint) drops it unless the same PATCH ranks the requirement anew.
    if requirement.sprint_id != before["sprint_id"] and "queue_position" not in data:
        requirement.queue_position = None

    # blocked_from bookkeeping -- the stage to return to when unblocked,
    # computed from the transition, never sent directly by the client
    # (RequirementUpdate has no such field). Ported from
    # static/js/reqpane.js's rqpStatusPatch.
    if requirement.status != before["status"]:
        requirement.blocked_from = before["status"] if requirement.status == "Blocked" else None

    requirement.updated_at = utc_now()

    after = _snapshot(requirement, _REQUIREMENT_EVENT_FIELDS)
    if before["sprint_id"] != after["sprint_id"]:
        # Logged only on an actual change, not every PATCH -- ported invariant,
        # see service.record_sprint_history's docstring.
        await service.record_sprint_history(db, board, requirement)
    changes = _diff(before, after, _REQUIREMENT_EVENT_FIELDS)
    if changes:
        await service.write_event(db, board, ctx.user_id, "requirement.updated", "requirement", requirement.id, changes)

    # Wake the sprint's agent when NotStarted work lands in (or is re-ranked
    # within) a sprint, and when a Blocked requirement is answered back to
    # NotStarted inside one -- answer-and-unblock is how a question gets
    # picked up again. maybe_wake_agent only acts on an open sprint with an
    # idle agent.
    if (
        (("sprint_id" in changes or "queue_position" in changes) and requirement.status == "NotStarted")
        or (
            before["status"] != "NotStarted"
            and requirement.status == "NotStarted"
            and requirement.sprint_id is not None
        )
    ):
        await maybe_wake_agent(db, board, requirement.sprint_id)

    await db.commit()
    await db.refresh(requirement)
    return await _requirement_read(db, board, requirement)


# Archive / restore (FS-REQ-79). The reversible half of removing a
# requirement, as for users and wireframes: archiving takes it out of every
# sprint board, roll-up, burndown and default list while keeping every field,
# so Restore puts it back exactly where it was. Delete is only offered once a
# requirement is archived.


@router.post("/projects/{project_id}/board/requirements/{requirement_id}/archive", response_model=RequirementRead)
async def archive_requirement(
    project_id: UUID,
    requirement_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """Archiving an archived requirement is a no-op, not an error."""
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    requirement = await _get_requirement(db, board, requirement_id, archived=True)
    if requirement.archived_at is None:
        requirement.archived_at = utc_now()
        requirement.updated_at = requirement.archived_at
        await service.write_event(
            db, board, ctx.user_id, "requirement.archived", "requirement", requirement.id, {"title": requirement.title}
        )
        await db.commit()
        await db.refresh(requirement)
    return await _requirement_read(db, board, requirement)


@router.post("/projects/{project_id}/board/requirements/{requirement_id}/restore", response_model=RequirementRead)
async def restore_requirement(
    project_id: UUID,
    requirement_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """Undo archive_requirement. Only ``archived_at`` is cleared: it returns
    to the epic, sprint and status it had (a sprint closed meanwhile has
    already sent it back to the backlog, as it did every other open item)."""
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    requirement = await _get_requirement(db, board, requirement_id, archived=True)
    if requirement.archived_at is not None:
        requirement.archived_at = None
        requirement.updated_at = utc_now()
        await service.write_event(
            db, board, ctx.user_id, "requirement.restored", "requirement", requirement.id, {"title": requirement.title}
        )
        await db.commit()
        await db.refresh(requirement)
    return await _requirement_read(db, board, requirement)


@router.delete("/projects/{project_id}/board/requirements/{requirement_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_requirement(
    project_id: UUID,
    requirement_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> None:
    """Delete an ARCHIVED requirement (409 for a live one: archive it first).
    The row is soft-deleted with its comments/attachments -- ported deletion
    semantics, software-management store.py's delete_requirement -- but
    nothing on the board can bring it back."""
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    requirement = await _get_requirement(db, board, requirement_id, archived=True)
    if requirement.archived_at is None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Only archived requirements can be deleted. Archive it first.",
        )
    now = utc_now()
    await db.execute(
        Comment.__table__.update()
        .where(Comment.board_id == board.id, Comment.entity_id == requirement.id)
        .values(deleted_at=now)
    )
    await db.execute(
        Attachment.__table__.update()
        .where(Attachment.board_id == board.id, Attachment.entity_id == requirement.id)
        .values(deleted_at=now)
    )
    requirement.deleted_at = now
    await service.write_event(
        db, board, ctx.user_id, "requirement.deleted", "requirement", requirement.id, {"title": requirement.title}
    )
    await db.commit()


@router.post("/projects/{project_id}/board/requirements/{requirement_id}/claim", response_model=RequirementRead)
async def claim_requirement_route(
    project_id: UUID,
    requirement_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> dict:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    result = await service.claim_requirement(db, board, requirement_id, ctx.user_id)
    if result == service.ClaimResult.NOT_FOUND:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Requirement not found")
    if result == service.ClaimResult.NOT_CLAIMABLE:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Requirement is no longer claimable")
    await db.commit()
    await db.refresh(result)
    return await _requirement_read(db, board, result)


# ── Docs ─────────────────────────────────────────────────────────────────


async def _get_doc(db: AsyncSession, board: Board, doc_id: UUID) -> Doc:
    doc = (
        await db.execute(
            select(Doc).where(Doc.id == doc_id, Doc.board_id == board.id, Doc.deleted_at.is_(None))
        )
    ).scalar_one_or_none()
    if doc is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Doc not found")
    return doc


@router.get("/projects/{project_id}/board/docs", response_model=list[DocRead])
async def list_docs(
    project_id: UUID,
    epic_id: UUID | None = Query(None),
    ctx: ScopeContext = Depends(require_permission("board:read")),
    db: AsyncSession = Depends(get_db),
) -> list[Doc]:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    stmt = select(Doc).where(Doc.board_id == board.id, Doc.deleted_at.is_(None))
    if epic_id is not None:
        stmt = stmt.where(Doc.epic_id == epic_id)
    result = await db.execute(stmt.order_by(Doc.seq))
    return list(result.scalars().all())


@router.post("/projects/{project_id}/board/docs", response_model=DocRead, status_code=status.HTTP_201_CREATED)
async def create_doc(
    project_id: UUID,
    payload: DocCreate,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> Doc:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    if payload.epic_id is not None:
        await _get_epic(db, board, payload.epic_id)
    seq = await service._next_seq(db, board, "doc_seq")
    doc = Doc(board_id=board.id, account_id=board.account_id, seq=seq, created_by=ctx.user_id, **payload.model_dump())
    db.add(doc)
    await db.flush()
    await service.write_event(db, board, ctx.user_id, "doc.created", "doc", doc.id, {"title": doc.title})
    await db.commit()
    await db.refresh(doc)
    return doc


@router.get("/projects/{project_id}/board/docs/{doc_id}", response_model=DocRead)
async def get_doc(
    project_id: UUID,
    doc_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:read")),
    db: AsyncSession = Depends(get_db),
) -> Doc:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    return await _get_doc(db, board, doc_id)


@router.patch("/projects/{project_id}/board/docs/{doc_id}", response_model=DocRead)
async def update_doc(
    project_id: UUID,
    doc_id: UUID,
    payload: DocUpdate,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> Doc:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    doc = await _get_doc(db, board, doc_id)
    data = payload.model_dump(exclude_unset=True)
    before = _snapshot(doc, _DOC_EVENT_FIELDS)
    clear_epic = data.pop("clear_epic", False)
    if clear_epic:
        doc.epic_id = None
    elif data.get("epic_id") is not None:
        await _get_epic(db, board, data["epic_id"])
    for field, value in data.items():
        if field == "epic_id" and value is None:
            continue
        setattr(doc, field, value)
    doc.updated_at = utc_now()
    changes = _diff(before, _snapshot(doc, _DOC_EVENT_FIELDS), _DOC_EVENT_FIELDS)
    if changes:
        await service.write_event(db, board, ctx.user_id, "doc.updated", "doc", doc.id, changes)
    await db.commit()
    await db.refresh(doc)
    return doc


@router.delete("/projects/{project_id}/board/docs/{doc_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_doc(
    project_id: UUID,
    doc_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> None:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    doc = await _get_doc(db, board, doc_id)
    now = utc_now()
    await db.execute(
        Comment.__table__.update()
        .where(Comment.board_id == board.id, Comment.entity_id == doc.id)
        .values(deleted_at=now)
    )
    await db.execute(
        Attachment.__table__.update()
        .where(Attachment.board_id == board.id, Attachment.entity_id == doc.id)
        .values(deleted_at=now)
    )
    doc.deleted_at = now
    await service.write_event(db, board, ctx.user_id, "doc.deleted", "doc", doc.id, {"title": doc.title})
    await db.commit()


# ── Comments ─────────────────────────────────────────────────────────────


@router.get("/projects/{project_id}/board/comments", response_model=list[CommentRead])
async def list_comments(
    project_id: UUID,
    entity_type: EntityType | None = Query(None),
    entity_id: UUID | None = Query(None),
    ctx: ScopeContext = Depends(require_permission("board:read")),
    db: AsyncSession = Depends(get_db),
) -> list[CommentRead]:
    """One entity's thread when filtered; every live comment on the board
    when not -- the board pages load the lot once for the comment counts on
    their cards and rows, rather than one request per entity."""
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    stmt = select(Comment).where(Comment.board_id == board.id, Comment.deleted_at.is_(None))
    if entity_type is not None:
        stmt = stmt.where(Comment.entity_type == entity_type)
    if entity_id is not None:
        stmt = stmt.where(Comment.entity_id == entity_id)
    comments = list((await db.execute(stmt.order_by(Comment.created_at))).scalars().all())
    return await _with_attachments(db, board, comments)


@router.post("/projects/{project_id}/board/comments", response_model=CommentRead, status_code=status.HTTP_201_CREATED)
async def create_comment(
    project_id: UUID,
    payload: CommentCreate,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> Comment:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    if not await service.entity_exists(db, board.id, payload.entity_type, payload.entity_id):
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Comment target does not exist")
    # A board-token request is attributed to the token's creator (author_id
    # is a users FK), so record the agent that owns the token explicitly --
    # it is what makes "Questions from the agent" on the sprint board work.
    # See the Comment model's docstring. A human-minted token (no agent row)
    # leaves it NULL, same as a human comment.
    agent_id = None
    if ctx.board_token_id is not None:
        agent_id = (
            await db.execute(
                select(Agent.id).where(Agent.board_id == board.id, Agent.board_token_id == ctx.board_token_id)
            )
        ).scalar_one_or_none()
    comment = Comment(
        board_id=board.id, account_id=board.account_id, author_id=ctx.user_id, agent_id=agent_id, **payload.model_dump()
    )
    db.add(comment)
    await db.flush()
    names = await _mention_names(db, board, mentions.mentioned_ids(comment.body))
    await service.write_event(
        db, board, ctx.user_id, "comment.created", payload.entity_type, payload.entity_id,
        {"comment_id": str(comment.id), "excerpt": _clip(mentions.render(comment.body, names))},
    )
    _stage_mentions(db, board, ctx, comment, names)
    await db.commit()
    await db.refresh(comment)
    # Files are uploaded to a comment after it exists, so a new one has none.
    return comment


# ── @-mentions (FS-REQ-80) ──────────────────────────────────────────────
#
# A mention is a token in the comment body (mentions.py). Only someone who
# can see the board -- an active member of its organisation, or an active
# super admin, the same people it can be assigned to -- is notified; a token
# naming anyone else stays in the text and reads as "@someone".


async def _mention_names(db: AsyncSession, board: Board, user_ids: list[UUID]) -> dict[UUID, str]:
    """Of ``user_ids``, those who can see this board, each with the name the
    organisation knows them by (shared with Slack, see slack_notify)."""
    return await slack_notify.mention_names(db, board.account_id, user_ids)


def _stage_mentions(db: AsyncSession, board: Board, ctx: ScopeContext, comment: Comment, names: dict[UUID, str]) -> None:
    """Record who this save newly mentions and have Slack tell them once the
    transaction commits. Sending happens after the response, and its
    failures are logged, never raised (slack_notify): a mention can cost a
    notification, never the comment."""
    already = list(comment.mentioned_user_ids or [])
    notify = mentions.to_notify(comment.body, already, ctx.user_id, names.keys())
    if not notify:
        return
    # A new list, not an in-place append: JSONB changes are only noticed on assignment.
    comment.mentioned_user_ids = already + [str(u) for u in notify]
    slack_notify.stage_mentions(db.sync_session, board, ctx.user_id, comment, notify)


async def _with_attachments(db: AsyncSession, board: Board, comments: list[Comment]) -> list[CommentRead]:
    """The comments as CommentRead, each with its uploaded files."""
    by_comment: dict[UUID, list[Attachment]] = {}
    if comments:
        rows = await db.execute(
            select(Attachment)
            .where(
                Attachment.board_id == board.id,
                Attachment.entity_type == "comment",
                Attachment.entity_id.in_([c.id for c in comments]),
                Attachment.status == "uploaded",
                Attachment.deleted_at.is_(None),
            )
            .order_by(Attachment.created_at)
        )
        for a in rows.scalars():
            by_comment.setdefault(a.entity_id, []).append(a)
    out = []
    for c in comments:
        read = CommentRead.model_validate(c)
        read.attachments = [AttachmentRead.model_validate(a) for a in by_comment.get(c.id, [])]
        out.append(read)
    return out


async def _acting_agent_id(db: AsyncSession, board: Board, ctx: ScopeContext) -> UUID | None:
    if ctx.board_token_id is None:
        return None
    return (
        await db.execute(select(Agent.id).where(Agent.board_id == board.id, Agent.board_token_id == ctx.board_token_id))
    ).scalar_one_or_none()


async def _is_comment_author(db: AsyncSession, board: Board, ctx: ScopeContext, comment: Comment) -> bool:
    """Whether the caller wrote this comment -- see delete_comment for why an
    agent and the person who minted its token are different authors."""
    acting_agent_id = await _acting_agent_id(db, board, ctx)
    if acting_agent_id is not None:
        return comment.agent_id == acting_agent_id
    return comment.author_id == ctx.user_id and comment.agent_id is None


async def _live_comment(db: AsyncSession, board: Board, comment_id: UUID) -> Comment:
    comment = (
        await db.execute(
            select(Comment).where(Comment.id == comment_id, Comment.board_id == board.id, Comment.deleted_at.is_(None))
        )
    ).scalar_one_or_none()
    if comment is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Comment not found")
    return comment


@router.patch("/projects/{project_id}/board/comments/{comment_id}", response_model=CommentRead)
async def update_comment(
    project_id: UUID,
    comment_id: UUID,
    payload: CommentUpdate,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> CommentRead:
    """Change what a comment says. Only its author may -- the same identity
    rule as delete_comment, for the same reason: write access to the board is
    not licence to put words in a colleague's mouth."""
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    comment = await _live_comment(db, board, comment_id)
    if not await _is_comment_author(db, board, ctx, comment):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="You can only edit your own comments")
    body = payload.body.strip()
    if body == comment.body:
        return (await _with_attachments(db, board, [comment]))[0]
    if not body:
        # A comment may be files alone, but never nothing at all.
        has_files = (
            await db.execute(
                select(Attachment.id).where(
                    Attachment.board_id == board.id,
                    Attachment.entity_type == "comment",
                    Attachment.entity_id == comment.id,
                    Attachment.status == "uploaded",
                    Attachment.deleted_at.is_(None),
                ).limit(1)
            )
        ).first()
        if has_files is None:
            raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="A comment needs text or files")
    comment.body = body
    comment.edited_at = utc_now()
    names = await _mention_names(db, board, mentions.mentioned_ids(comment.body))
    await service.write_event(
        db, board, ctx.user_id, "comment.edited", comment.entity_type, comment.entity_id,
        {"comment_id": str(comment.id), "excerpt": _clip(mentions.render(comment.body, names))},
    )
    _stage_mentions(db, board, ctx, comment, names)
    await db.commit()
    await db.refresh(comment)
    return (await _with_attachments(db, board, [comment]))[0]


@router.delete("/projects/{project_id}/board/comments/{comment_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_comment(
    project_id: UUID,
    comment_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> None:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    comment = await _live_comment(db, board, comment_id)
    # Deletable only by the identity that wrote it, as in software-management
    # (its author is free text, so an agent's comment is the agent's, not its
    # operator's). Here a board-token request is attributed to the token's
    # creator, so author_id alone would let an agent and the person who
    # minted its token delete each other's comments: resolve the acting
    # agent exactly as create_comment does and match on that instead. A
    # human request -- or a human-minted token, which has no agent row --
    # owns only its own agent-less comments. board:write says you may write
    # to the board, not that you may unsay what a colleague said.
    if not await _is_comment_author(db, board, ctx, comment):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="You can only delete your own comments")
    comment.deleted_at = utc_now()
    # Its files go with it, the way an epic's do when the epic is deleted.
    await db.execute(
        Attachment.__table__.update()
        .where(
            Attachment.board_id == board.id,
            Attachment.entity_type == "comment",
            Attachment.entity_id == comment.id,
            Attachment.deleted_at.is_(None),
        )
        .values(deleted_at=comment.deleted_at)
    )
    names = await _mention_names(db, board, mentions.mentioned_ids(comment.body))
    await service.write_event(
        db, board, ctx.user_id, "comment.deleted", comment.entity_type, comment.entity_id,
        {"excerpt": _clip(mentions.render(comment.body, names))},
    )
    await db.commit()


# ── Project key ──────────────────────────────────────────────────────────
#
# The short code every board id starts with (IA-REQ-5), unique within the
# organisation so an id names one thing wherever it is quoted. Like an
# environment address it belongs to the lineage, not a version: get_project,
# not get_writable_project, and on the EXEMPT list in test_lock_coverage.py.
# Renaming it renames every id in the project at once -- none is stored.


@router.get("/projects/{project_id}/board/key", response_model=BoardKeyRead)
async def get_board_key(
    project_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:read")),
    db: AsyncSession = Depends(get_db),
) -> BoardKeyRead:
    project = await get_project(db, project_id, ctx)
    return BoardKeyRead(key=(await _board(db, project, ctx)).key)


@router.put("/projects/{project_id}/board/key", response_model=BoardKeyRead)
async def set_board_key(
    project_id: UUID,
    payload: BoardKeyWrite,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> BoardKeyRead:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    if payload.key != board.key:
        clash = (
            await db.execute(
                select(Board.id).where(Board.account_id == board.account_id, Board.key == payload.key, Board.id != board.id)
            )
        ).scalar_one_or_none()
        if clash is not None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT, detail=f"Another project in this organisation already uses {payload.key}"
            )
        before = board.key
        board.key = payload.key
        await service.write_event(db, board, ctx.user_id, "board.key_changed", "board", board.id, {"from": before, "to": payload.key})
        await db.commit()
        remember_board_key(board)
    return BoardKeyRead(key=board.key)


# ── Team ─────────────────────────────────────────────────────────────────
#
# The product manager and support developer feedback is routed to on Slack
# (slack_notify). Lineage state like the key: get_project, lock-exempt.


@router.get("/projects/{project_id}/board/team", response_model=BoardTeam)
async def get_board_team(
    project_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:read")),
    db: AsyncSession = Depends(get_db),
) -> BoardTeam:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    return BoardTeam(product_manager_id=board.product_manager_id, support_dev_id=board.support_dev_id)


@router.put("/projects/{project_id}/board/team", response_model=BoardTeam)
async def set_board_team(
    project_id: UUID,
    payload: BoardTeam,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> BoardTeam:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    for user_id in (payload.product_manager_id, payload.support_dev_id):
        if user_id is not None and (await db.execute(_super_admins_query().where(User.id == user_id))).scalar_one_or_none() is None:
            raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Only a super admin can fill this role")
    before = {"product_manager_id": board.product_manager_id, "support_dev_id": board.support_dev_id}
    board.product_manager_id = payload.product_manager_id
    board.support_dev_id = payload.support_dev_id
    changed = _diff(before, {"product_manager_id": board.product_manager_id, "support_dev_id": board.support_dev_id}, tuple(before))
    if changed:
        await service.write_event(db, board, ctx.user_id, "board.team_changed", "board", board.id, changed)
    await db.commit()
    return BoardTeam(product_manager_id=board.product_manager_id, support_dev_id=board.support_dev_id)


# ── Environments ─────────────────────────────────────────────────────────
#
# Where a build of this product can actually be reached, in the order a build
# is promoted through them. The list is the board's own: every board starts
# with UAT, Staging and Production (service.get_or_create_board), and the
# project adds, renames, reorders and removes from there (a6d3f9c2e814).
#
# A report names the environment it was seen in by slug, so the slug is the
# one thing that never changes: minted from the first label, kept through
# renames, and an environment that reports were raised against cannot be
# removed -- its reports would be left naming nothing.
#
# Only board:write edits the list; everyone with board:read sees the links,
# which is the point (see the Feedback section below). Every route here uses
# get_project, not get_writable_project: an address belongs to the lineage,
# so a frozen design version must neither carry a copy of its own nor stop a
# wrong link being corrected. See test_lock_coverage.py.


def _slug_for(label: str, taken: set[str]) -> str:
    """A slug for a new environment: its label, lower-cased and hyphenated,
    short enough to leave room for a numeric suffix when it is already used."""
    base = re.sub(r"[^a-z0-9]+", "-", label.lower()).strip("-")[:12].strip("-") or "env"
    slug, n = base, 2
    while slug in taken:
        slug, n = f"{base}-{n}", n + 1
    return slug


async def _environments(db: AsyncSession, board: Board) -> list[Environment]:
    return list(
        (
            await db.execute(
                select(Environment)
                .where(Environment.board_id == board.id)
                .order_by(Environment.position, Environment.created_at)
            )
        ).scalars()
    )


async def _environment(db: AsyncSession, board: Board, slug: str) -> Environment:
    row = (
        await db.execute(select(Environment).where(Environment.board_id == board.id, Environment.slug == slug))
    ).scalar_one_or_none()
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Environment not found")
    return row


async def _environment_rows(db: AsyncSession, board: Board) -> list[EnvironmentRead]:
    """Every environment, with an address or not, in list order."""
    counts = dict(
        (
            await db.execute(
                select(Feedback.environment, func.count())
                .where(Feedback.board_id == board.id)
                .group_by(Feedback.environment)
            )
        ).all()
    )
    return [
        EnvironmentRead(
            slug=row.slug,
            label=row.label,
            url=row.url or None,
            updated_at=row.updated_at if row.url else None,
            feedback_count=counts.get(row.slug, 0),
        )
        for row in await _environments(db, board)
    ]


def _refuse_duplicate_label(rows: list[Environment], label: str, own: Environment | None = None) -> None:
    # Two environments both called "Staging" would make a report's
    # environment ambiguous to anyone reading it.
    if any(r is not own and r.label.casefold() == label.casefold() for r in rows):
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=f'There is already an environment called "{label}"')


@router.get("/projects/{project_id}/board/environments", response_model=list[EnvironmentRead])
async def list_environments(
    project_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:read")),
    db: AsyncSession = Depends(get_db),
) -> list[EnvironmentRead]:
    project = await get_project(db, project_id, ctx)
    return await _environment_rows(db, await _board(db, project, ctx))


@router.post(
    "/projects/{project_id}/board/environments",
    response_model=list[EnvironmentRead],
    status_code=status.HTTP_201_CREATED,
)
async def create_environment(
    project_id: UUID,
    payload: EnvironmentCreate,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> list[EnvironmentRead]:
    project = await get_project(db, project_id, ctx)
    # Under the board's row lock, so two people adding at once cannot mint the
    # same slug or the same position.
    board = await service._lock_board(db, await _board(db, project, ctx))
    rows = await _environments(db, board)
    _refuse_duplicate_label(rows, payload.label)
    row = Environment(
        board_id=board.id,
        account_id=board.account_id,
        # "order" is reserved: PUT .../environments/order is the reorder route.
        slug=_slug_for(payload.label, {r.slug for r in rows} | {"order"}),
        label=payload.label,
        position=max((r.position for r in rows), default=-1) + 1,
        url=payload.url,
        updated_by=ctx.user_id,
    )
    db.add(row)
    await db.flush()
    await service.write_event(
        db, board, ctx.user_id, "environment.created", "environment", row.id, {"slug": row.slug, "label": row.label}
    )
    await db.commit()
    return await _environment_rows(db, board)


@router.put("/projects/{project_id}/board/environments/order", response_model=list[EnvironmentRead])
async def reorder_environments(
    project_id: UUID,
    payload: EnvironmentOrder,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> list[EnvironmentRead]:
    project = await get_project(db, project_id, ctx)
    board = await service._lock_board(db, await _board(db, project, ctx))
    rows = {r.slug: r for r in await _environments(db, board)}
    # The whole list, exactly once each: a partial order would leave the rest
    # nowhere in particular, and one written against a stale list would drop
    # an environment someone else just added.
    if sorted(payload.slugs) != sorted(rows):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="The environments have changed; reload and try again"
        )
    for position, slug in enumerate(payload.slugs):
        rows[slug].position = position
    await db.commit()
    return await _environment_rows(db, board)


@router.put("/projects/{project_id}/board/environments/{slug}", response_model=list[EnvironmentRead])
async def set_environment(
    project_id: UUID,
    slug: str,
    payload: EnvironmentWrite,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> list[EnvironmentRead]:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    row = await _environment(db, board, slug)
    changed: dict[str, str] = {}
    if payload.label is not None and payload.label != row.label:
        _refuse_duplicate_label(await _environments(db, board), payload.label, own=row)
        row.label = payload.label
        changed["label"] = payload.label
    # A blank URL clears the address and keeps the environment. Reports
    # already filed against it are untouched: they name it by slug.
    if payload.url is not None and payload.url != row.url:
        row.url = payload.url
        changed["url"] = payload.url
    if changed:
        row.updated_by = ctx.user_id
        row.updated_at = utc_now()
        event = "environment.cleared" if changed.get("url") == "" and len(changed) == 1 else "environment.set"
        await service.write_event(db, board, ctx.user_id, event, "environment", row.id, {"slug": slug, **changed})
    await db.commit()
    return await _environment_rows(db, board)


@router.delete("/projects/{project_id}/board/environments/{slug}", response_model=list[EnvironmentRead])
async def delete_environment(
    project_id: UUID,
    slug: str,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> list[EnvironmentRead]:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    row = await _environment(db, board, slug)
    reports = (
        await db.execute(
            select(func.count()).where(Feedback.board_id == board.id, Feedback.environment == slug)
        )
    ).scalar_one()
    if reports:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"{reports} feedback report(s) were raised against {row.label}; it cannot be removed while they exist",
        )
    await db.delete(row)
    await service.write_event(
        db, board, ctx.user_id, "environment.deleted", "environment", row.id, {"slug": slug, "label": row.label}
    )
    await db.commit()
    return await _environment_rows(db, board)


async def _require_environment(db: AsyncSession, board: Board, slug: str) -> None:
    """A report must be raised against an environment this board has."""
    exists = (
        await db.execute(select(Environment.id).where(Environment.board_id == board.id, Environment.slug == slug))
    ).scalar_one_or_none()
    if exists is None:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Unknown environment")


# ── Feedback ─────────────────────────────────────────────────────────────
#
# What an organisation user noticed in one of those environments. This is the
# one board route an organisation *member* or *viewer* may write to:
# ``feedback:create`` opens the POST below and nothing else, the same shape as
# ``tasks:create`` on wireframe annotations. Neither can triage, edit or
# delete a report -- not even their own -- because each of those is
# board:write.
#
# Reports are deliberately not requirements: a report is what was seen, in the
# reporter's words, against the environment they saw it in. An admin triages
# through ``status``, and only what survives triage becomes board work.


async def _get_feedback(db: AsyncSession, board: Board, feedback_id: UUID) -> Feedback:
    item = (
        await db.execute(select(Feedback).where(Feedback.id == feedback_id, Feedback.board_id == board.id))
    ).scalar_one_or_none()
    if item is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Feedback not found")
    return item


async def _auto_assign_feedback(db: AsyncSession, board: Board, item: Feedback) -> None:
    """Hand a new report to whoever the Slack routing tells about it (FS-REQ-82).

    slack_notify.feedback_owner reads the same table as the notices, so the
    person assigned is the person messaged -- the support developer for a New
    report. An assignee already set is left alone, and so is a team member who
    can no longer be assigned (no longer an active super admin): the report
    still lands, unassigned, rather than failing over a stale Project details
    entry. The event's own detail is unchanged, so this sends no second
    "assigned" message on top of the new-report notice.
    """
    if item.assignee_id is not None:
        return
    owner = slack_notify.feedback_owner(board, item.status)
    if owner is None:
        return
    try:
        await _validate_assignee(db, board, owner)
    except HTTPException:
        return
    item.assignee_id = owner


@router.get("/projects/{project_id}/board/feedback", response_model=list[FeedbackRead])
async def list_feedback(
    project_id: UUID,
    environment: str | None = Query(None),
    severity: FeedbackSeverity | None = Query(None),
    ctx: ScopeContext = Depends(require_permission("board:read")),
    db: AsyncSession = Depends(get_db),
) -> list[FeedbackRead]:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    # Newest first: a triage queue is read from the top, unlike the rest of the
    # board, which reads in the order things were numbered.
    stmt = select(Feedback).where(Feedback.board_id == board.id).order_by(Feedback.created_at.desc())
    if environment is not None:
        stmt = stmt.where(Feedback.environment == environment)
    if severity is not None:
        stmt = stmt.where(Feedback.severity == severity)
    items = list((await db.execute(stmt)).scalars().all())

    # One grouped count for the whole page rather than a listAttachments call
    # per row: an admin scanning the queue wants to see which reports carry
    # evidence, and that must not cost a query each.
    counts = dict(
        (
            await db.execute(
                select(Attachment.entity_id, func.count())
                .where(
                    Attachment.board_id == board.id,
                    Attachment.entity_type == "feedback",
                    Attachment.status == "uploaded",
                )
                .group_by(Attachment.entity_id)
            )
        ).all()
    )
    rows = [FeedbackRead.model_validate(item) for item in items]
    for row in rows:
        row.screenshot_count = counts.get(row.id, 0)
    return rows


@router.post("/projects/{project_id}/board/feedback", response_model=FeedbackRead, status_code=status.HTTP_201_CREATED)
async def create_feedback(
    project_id: UUID,
    payload: FeedbackCreate,
    ctx: ScopeContext = Depends(require_any_permission(["board:write", "feedback:create"])),
    db: AsyncSession = Depends(get_db),
) -> Feedback:
    # An organisation member reads the whole product and writes nothing except
    # tasks and this. Unlike create_annotation there is no narrower check in
    # the body: every field of a report is the reporter's to fill in, and the
    # status it lands in is not one of them -- FeedbackCreate has no status, so
    # a report always starts at "New", and only board:write moves it.
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    await _require_environment(db, board, payload.environment)
    # Snapshot the reporter, so a report still says who filed it once that
    # person has left the organisation (same reason as WireframeAuditLog).
    user = await db.get(User, ctx.user_id) if ctx.user_id else None
    seq = await service._next_seq(db, board, "feedback_seq")
    item = Feedback(
        board_id=board.id,
        account_id=board.account_id,
        seq=seq,
        raised_by=ctx.user_id,
        raised_by_name=user.name if user else None,
        raised_by_email=user.email if user else None,
        **payload.model_dump(),
    )
    db.add(item)
    await db.flush()
    await _auto_assign_feedback(db, board, item)
    await service.write_event(
        db,
        board,
        ctx.user_id,
        "feedback.created",
        "feedback",
        item.id,
        {"environment": item.environment, "kind": item.kind, "severity": item.severity},
    )
    await db.commit()
    await db.refresh(item)
    return item


@router.patch("/projects/{project_id}/board/feedback/{feedback_id}", response_model=FeedbackRead)
async def update_feedback(
    project_id: UUID,
    feedback_id: UUID,
    payload: FeedbackUpdate,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> Feedback:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    item = await _get_feedback(db, board, feedback_id)
    if payload.environment is not None and payload.environment != item.environment:
        await _require_environment(db, board, payload.environment)
    if payload.assignee_id is not None:
        await _validate_assignee(db, board, payload.assignee_id)
    tracked = ("status", "assignee_id", "estimate_hours", "actual_hours")
    before = _snapshot(item, tracked)
    fields = payload.model_dump(exclude_unset=True, exclude={"clear_assignee", "assignee_id", "estimate_hours", "actual_hours"})
    for field, value in fields.items():
        if value is not None:
            setattr(item, field, value)
    # Same rule as RequirementUpdate: a null id is "not sent", clearing is the
    # flag; a null estimate is "not estimated", so it needs no flag.
    if payload.clear_assignee:
        item.assignee_id = None
    elif payload.assignee_id is not None:
        item.assignee_id = payload.assignee_id
    if "estimate_hours" in payload.model_fields_set:
        item.estimate_hours = payload.estimate_hours
    if "actual_hours" in payload.model_fields_set:
        item.actual_hours = payload.actual_hours
    now = utc_now()
    item.resolved_at = service.resolution_stamp(before["status"], item.status, item.resolved_at, now)
    item.updated_at = now
    # Status, assignee and estimate are triage decisions worth an event;
    # correcting a title is not, and logging it would bury the ones that are.
    changed = _diff(before, _snapshot(item, tracked), tracked)
    if changed:
        await service.write_event(db, board, ctx.user_id, "feedback.triaged", "feedback", item.id, changed)
    await db.commit()
    await db.refresh(item)
    return item


@router.post(
    "/projects/{project_id}/board/feedback/{feedback_id}/requirement",
    response_model=FeedbackRead,
    status_code=status.HTTP_201_CREATED,
)
async def create_requirement_from_feedback(
    project_id: UUID,
    feedback_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> Feedback:
    """Raise a board requirement from a report (FS-REQ-51).

    The requirement starts from the report -- its title, its words, where and
    by whom it was seen, a priority matching its severity, its assignee and
    estimate -- and its screenshots are copied across, so the requirement
    stands on its own if the report is later deleted. A report may raise as
    many requirements as the fix needs: each remembers the report
    (``feedback_id``), and once it has any the maintenance log charges the
    report at their summed estimates instead of its own (FS-REQ-54).

    Answers with the report, whose ``requirement_id`` is the requirement just
    raised; the client loads the requirements themselves through the board.
    """
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    item = await _get_feedback(db, board, feedback_id)
    environment = (
        await db.execute(
            select(Environment.label).where(Environment.board_id == board.id, Environment.slug == item.environment)
        )
    ).scalar_one_or_none()
    fields = service.requirement_from_feedback(item, environment or item.environment)
    # A former member may still be the report's assignee; the requirement
    # simply starts unassigned rather than failing the whole raise.
    try:
        await _validate_assignee(db, board, fields["assignee_id"])
    except HTTPException:
        fields["assignee_id"] = None
    _, requirement = await create_requirement_content(db, project, ctx, RequirementCreate(**fields))
    await _copy_screenshots(db, board, item, requirement, ctx.user_id)
    requirement.feedback_id = item.id
    item.requirement_id = requirement.id
    item.updated_at = utc_now()
    await service.write_event(
        db, board, ctx.user_id, "feedback.requirement_created", "feedback", item.id,
        {"requirement_id": str(requirement.id)},
    )
    await db.commit()
    await db.refresh(item)
    return item


async def _copy_screenshots(
    db: AsyncSession, board: Board, item: Feedback, requirement: Requirement, actor_id: UUID | None
) -> None:
    """Copy a report's uploaded screenshots onto a requirement, object and row.

    A copy, not a re-pointed row: deleting the report (or one of its
    screenshots) must not take the requirement's evidence with it. Without a
    bucket there is nothing to copy; an object already gone from storage is
    skipped, as finish_document_copies skips one when a project is versioned.
    """
    if not get_settings().documents_bucket:
        return
    shots = (
        await db.execute(
            select(Attachment)
            .where(
                Attachment.board_id == board.id,
                Attachment.entity_type == "feedback",
                Attachment.entity_id == item.id,
                Attachment.status == "uploaded",
                Attachment.deleted_at.is_(None),
            )
            .order_by(Attachment.created_at)
        )
    ).scalars().all()
    for shot in shots:
        attachment_id = uuid4()
        key = _attachment_key(board.account_id, board.id, attachment_id, shot.filename)
        try:
            await storage.copy_object(shot.s3_key, key)
        except storage.ObjectMissing:
            continue
        except storage.StorageNotConfigured:
            return
        db.add(
            Attachment(
                id=attachment_id,
                board_id=board.id,
                account_id=board.account_id,
                entity_type="requirement",
                entity_id=requirement.id,
                filename=shot.filename,
                content_type=shot.content_type,
                size_bytes=shot.size_bytes,
                s3_key=key,
                status="uploaded",
                created_by=actor_id,
            )
        )


@router.delete("/projects/{project_id}/board/feedback/{feedback_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_feedback(
    project_id: UUID,
    feedback_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> None:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    item = await _get_feedback(db, board, feedback_id)
    # Its thread goes with it, as an epic's does: a comment on nothing is
    # noise in the board-wide comment list.
    await db.execute(
        Comment.__table__.update()
        .where(
            Comment.board_id == board.id,
            Comment.entity_type == "feedback",
            Comment.entity_id == item.id,
            Comment.deleted_at.is_(None),
        )
        .values(deleted_at=utc_now())
    )
    await db.delete(item)
    await db.commit()


# ── Maintenance contracts (FS-REQ-54) ────────────────────────────────────
#
# What the client buys each month to have reports fixed. Dated rows rather
# than one editable figure, because the agreement changes over time and the
# months already gone keep the hours they were sold with. Admin-only in both
# directions it matters: anyone on the board reads them (members see the
# balance their reports draw on), only board:write records or changes one.
# The month-by-month maths is the client's (feedback/maintenance.ts) -- the
# inputs are these rows and the feedback list it already holds.


async def _get_contract(db: AsyncSession, board: Board, contract_id: UUID) -> MaintenanceContract:
    row = (
        await db.execute(
            select(MaintenanceContract).where(
                MaintenanceContract.id == contract_id, MaintenanceContract.board_id == board.id
            )
        )
    ).scalar_one_or_none()
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Maintenance contract not found")
    return row


def _contract_detail(row: MaintenanceContract) -> dict:
    """The contract's terms for the feed, dates as ISO strings (JSONB)."""
    return {f: _jsonable(getattr(row, f)) for f in ("start_date", "end_date", "hours_per_month")}


@router.get("/projects/{project_id}/board/maintenance-contracts", response_model=list[MaintenanceContractRead])
async def list_maintenance_contracts(
    project_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:read")),
    db: AsyncSession = Depends(get_db),
) -> list[MaintenanceContract]:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    rows = await db.execute(
        select(MaintenanceContract)
        .where(MaintenanceContract.board_id == board.id)
        .order_by(MaintenanceContract.start_date, MaintenanceContract.created_at)
    )
    return list(rows.scalars().all())


@router.post(
    "/projects/{project_id}/board/maintenance-contracts",
    response_model=MaintenanceContractRead,
    status_code=status.HTTP_201_CREATED,
)
async def create_maintenance_contract(
    project_id: UUID,
    payload: MaintenanceContractCreate,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> MaintenanceContract:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    row = MaintenanceContract(
        board_id=board.id, account_id=board.account_id, created_by=ctx.user_id, **payload.model_dump()
    )
    db.add(row)
    await db.flush()
    await service.write_event(
        db, board, ctx.user_id, "maintenance_contract.created", "maintenance_contract", row.id,
        _contract_detail(row),
    )
    await db.commit()
    await db.refresh(row)
    return row


@router.patch(
    "/projects/{project_id}/board/maintenance-contracts/{contract_id}", response_model=MaintenanceContractRead
)
async def update_maintenance_contract(
    project_id: UUID,
    contract_id: UUID,
    payload: MaintenanceContractUpdate,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> MaintenanceContract:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    row = await _get_contract(db, board, contract_id)
    tracked = ("start_date", "end_date", "hours_per_month")
    before = _snapshot(row, tracked)
    sent = payload.model_fields_set
    if "start_date" in sent and payload.start_date is not None:
        row.start_date = payload.start_date
    if "end_date" in sent:
        row.end_date = payload.end_date
    if "hours_per_month" in sent and payload.hours_per_month is not None:
        row.hours_per_month = payload.hours_per_month
    if row.end_date is not None and row.end_date < row.start_date:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="A contract cannot end before it starts"
        )
    changed = _diff(before, _snapshot(row, tracked), tracked)
    if changed:
        row.updated_at = utc_now()
        await service.write_event(
            db, board, ctx.user_id, "maintenance_contract.updated", "maintenance_contract", row.id, changed
        )
    await db.commit()
    await db.refresh(row)
    return row


@router.delete(
    "/projects/{project_id}/board/maintenance-contracts/{contract_id}", status_code=status.HTTP_204_NO_CONTENT
)
async def delete_maintenance_contract(
    project_id: UUID,
    contract_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> None:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    row = await _get_contract(db, board, contract_id)
    await service.write_event(
        db, board, ctx.user_id, "maintenance_contract.deleted", "maintenance_contract", row.id,
        _contract_detail(row),
    )
    await db.delete(row)
    await db.commit()


# ── Events (activity feed) ────────────────────────────────────────────────


@router.get("/projects/{project_id}/board/events", response_model=list[EventRead])
async def list_events(
    project_id: UUID,
    limit: int = Query(100, ge=1, le=500),
    entity_type: str | None = Query(None),
    entity_id: UUID | None = Query(None),
    ctx: ScopeContext = Depends(require_permission("board:read")),
    db: AsyncSession = Depends(get_db),
):
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    stmt = select(Event).where(Event.board_id == board.id)
    if entity_type is not None:
        stmt = stmt.where(Event.entity_type == entity_type)
    if entity_id is not None:
        stmt = stmt.where(Event.entity_id == entity_id)
    result = await db.execute(stmt.order_by(Event.created_at.desc()).limit(limit))
    return list(result.scalars().all())


# ── Attachments ──────────────────────────────────────────────────────────
#
# Reuses the same S3 bucket, presign helpers (storage.py) and pending/
# uploaded confirmation flow as project documents (documents.py) -- see that
# module's docstring for the security rationale (extension + MIME allow-list,
# magic-byte verification, random key, download forced as an attachment).


#: What a report's evidence may be. Enforced for *every* caller, not just the
#: member path, so anything hanging off a report is known to be an image the
#: client can decode and draw.
SCREENSHOT_TYPES = {"image/png", "image/jpeg"}

#: Board attachments also take an agent's test evidence: a self-contained HTML
#: report, or the JSON behind it. Safe to store because downloads are always
#: forced as a file (presign_get), never rendered on the studio's origin.
#: Board-only, like documents.py's EXTRA_TYPES: the Documents tab is unchanged.
#: A requirement's sample data is usually a CSV, so that is taken here too,
#: with example data's aliases (Windows browsers call it application/vnd.ms-excel).
BOARD_EXTRA_TYPES: dict[str, tuple[str, set[str]]] = {
    "html": ("text/html", {"text/html", ""}),
    "htm": ("text/html", {"text/html", ""}),
    "json": ("application/json", {"application/json", "text/json", "text/plain", ""}),
    "csv": EXTRA_TYPES["example_data"]["csv"],
}
ATTACHMENT_TYPES = {**ALLOWED_TYPES, **BOARD_EXTRA_TYPES}


async def _acting_token_name(db: AsyncSession, board: Board, ctx: ScopeContext) -> str | None:
    """Who a board-token request is, by name: the agent that owns the token,
    else the token's own label. None for a person -- created_by already says
    who they are, whereas for a token it is only the token's creator."""
    if ctx.board_token_id is None:
        return None
    agent_name = (
        await db.execute(select(Agent.name).where(Agent.board_id == board.id, Agent.board_token_id == ctx.board_token_id))
    ).scalar_one_or_none()
    if agent_name:
        return agent_name
    return (await db.execute(select(BoardToken.label).where(BoardToken.id == ctx.board_token_id))).scalar_one_or_none()


def _attachment_key(account_id: UUID, board_id: UUID, attachment_id: UUID, filename: str) -> str:
    return f"board-attachments/{account_id}/{board_id}/{attachment_id}/{filename}"


def _require_bucket() -> None:
    """503 rather than an uncaught 500 when DOCUMENTS_BUCKET is unset.

    documents.py guards every storage call this way; these routes did not, so
    an unconfigured deployment raised StorageNotConfigured out of presign_put.
    """
    if not get_settings().documents_bucket:
        raise _not_configured()


async def _authorise_screenshot(
    db: AsyncSession, board: Board, ctx: ScopeContext, entity_type: str, entity_id: UUID
) -> None:
    """The one place a caller without ``board:write`` may write to the board.

    An organisation member reads the whole product and writes nothing except
    tasks, a report, and the screenshots that report is about -- a report of
    what someone saw in UAT is a description of a picture, and a member who can
    file the words but not the picture has filed half of it. So these routes
    admit ``feedback:create`` and then refuse, here, everything that is not
    exactly that: any entity but a report, and any report but one the caller
    raised themselves.

    Deliberately *not* also gated on ``status == "New"``. It would close the
    report to new evidence the moment an admin opened it, and it would make an
    admin triaging in the second between create and upload fail an upload for a
    report that already exists -- a confusing loss for a small gain.
    """
    if ctx.has_permission("board:write"):
        return
    if entity_type != "feedback":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Access denied. Required permission: board:write",
        )
    # _get_feedback scopes on board_id and 404s, so this cannot be used to
    # probe another organisation's reports.
    report = await _get_feedback(db, board, entity_id)
    if report.raised_by != ctx.user_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You can only attach screenshots to a report you raised",
        )


async def _get_attachment(db: AsyncSession, board: Board, attachment_id: UUID) -> Attachment:
    a = (
        await db.execute(
            select(Attachment).where(
                Attachment.id == attachment_id, Attachment.board_id == board.id, Attachment.deleted_at.is_(None)
            )
        )
    ).scalar_one_or_none()
    if a is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Attachment not found")
    return a


@router.get("/projects/{project_id}/board/attachments", response_model=list[AttachmentRead])
async def list_attachments(
    project_id: UUID,
    entity_type: AttachmentEntityType = Query(...),
    entity_id: UUID = Query(...),
    ctx: ScopeContext = Depends(require_permission("board:read")),
    db: AsyncSession = Depends(get_db),
) -> list[Attachment]:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    result = await db.execute(
        select(Attachment).where(
            Attachment.board_id == board.id,
            Attachment.entity_type == entity_type,
            Attachment.entity_id == entity_id,
            Attachment.status == "uploaded",
            Attachment.deleted_at.is_(None),
        ).order_by(Attachment.created_at)
    )
    return list(result.scalars().all())


@router.post(
    "/projects/{project_id}/board/attachments",
    response_model=AttachmentUploadTicket,
    status_code=status.HTTP_201_CREATED,
)
async def request_attachment_upload(
    project_id: UUID,
    payload: AttachmentUploadRequest,
    ctx: ScopeContext = Depends(require_any_studio_permission(["board:write", "feedback:create"])),
    db: AsyncSession = Depends(get_db),
) -> AttachmentUploadTicket:
    _require_bucket()
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    await _authorise_screenshot(db, board, ctx, payload.entity_type, payload.entity_id)
    if not await service.entity_exists(db, board.id, payload.entity_type, payload.entity_id):
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Attachment target does not exist")
    # A comment's files are part of what its author said, so only they add
    # to it -- the same rule as deleting it.
    if payload.entity_type == "comment" and not await _is_comment_author(
        db, board, ctx, await _live_comment(db, board, payload.entity_id)
    ):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="You can only attach files to your own comments")

    settings = get_settings()
    max_bytes = settings.documents_max_bytes
    if payload.size_bytes > max_bytes:
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail=f"File too large: the limit is {max_bytes // (1024 * 1024)} MB per file",
        )

    ext = payload.filename.rsplit(".", 1)[-1].lower() if "." in payload.filename else ""
    canonical = ATTACHMENT_TYPES.get(ext)
    if canonical is None:
        accepted = ", ".join(f".{e}" for e in sorted(ATTACHMENT_TYPES))
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=f"File type not allowed. Accepted: {accepted}"
        )
    if payload.content_type not in canonical[1]:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Content type {payload.content_type!r} does not match a .{ext} file",
        )
    if payload.entity_type == "feedback" and canonical[0] not in SCREENSHOT_TYPES:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="A report takes screenshots only (PNG or JPEG)",
        )

    filename = sanitise_filename(payload.filename)
    attachment_id = uuid4()
    key = _attachment_key(board.account_id, board.id, attachment_id, filename)
    attachment = Attachment(
        id=attachment_id,
        board_id=board.id,
        account_id=board.account_id,
        entity_type=payload.entity_type,
        entity_id=payload.entity_id,
        filename=filename,
        content_type=canonical[0],
        size_bytes=payload.size_bytes,
        s3_key=key,
        status="pending",
        created_by=ctx.user_id,
        agent_name=await _acting_token_name(db, board, ctx),
        description=payload.description.strip(),
    )
    db.add(attachment)
    await db.commit()

    url = storage.presign_put(key, canonical[0], payload.size_bytes, PRESIGN_TTL_SECONDS)
    return AttachmentUploadTicket(
        attachment_id=attachment_id,
        upload_url=url,
        headers={"Content-Type": canonical[0]},
        expires_in=PRESIGN_TTL_SECONDS,
    )


@router.post("/projects/{project_id}/board/attachments/{attachment_id}/confirm", response_model=AttachmentRead)
async def confirm_attachment_upload(
    project_id: UUID,
    attachment_id: UUID,
    ctx: ScopeContext = Depends(require_any_studio_permission(["board:write", "feedback:create"])),
    db: AsyncSession = Depends(get_db),
) -> Attachment:
    _require_bucket()
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    attachment = await _get_attachment(db, board, attachment_id)
    # Narrow on the row, not a payload: the caller sends nothing here but an id,
    # and it is the pending row that says whose upload this is.
    if not ctx.has_permission("board:write") and (
        attachment.entity_type != "feedback" or attachment.created_by != ctx.user_id
    ):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Access denied. Required permission: board:write",
        )
    try:
        info = await storage.head_object(attachment.s3_key)
    except storage.ObjectMissing:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Upload not found in storage")

    async def reject(detail: str) -> None:
        """Bin the object and the row, then 422 -- confirm_document's contract.

        Verification matters more here than it does for documents: a member may
        upload a screenshot without holding board:write, and that file is
        decoded and drawn straight back to an admin triaging the report.
        "image/png" is trivially claimed by an SVG or an HTML document.
        """
        await storage.delete_object(attachment.s3_key)
        await db.delete(attachment)
        await db.commit()
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=detail)

    if info.size != attachment.size_bytes or info.size > get_settings().documents_max_bytes:
        await reject("Uploaded size does not match")
    if info.content_type and info.content_type.split(";")[0].strip().lower() != attachment.content_type:
        await reject("Uploaded file type does not match")
    signatures = MAGIC_BYTES.get(attachment.content_type)
    if signatures:
        head = await storage.read_object(attachment.s3_key, (0, 7))
        if not any(head.startswith(sig) for sig in signatures):
            await reject(f"The file does not look like a {attachment.filename.rsplit('.', 1)[-1].upper()} image")

    attachment.status = "uploaded"
    attachment.updated_at = utc_now()
    await service.write_event(
        db, board, ctx.user_id, "attachment.uploaded", attachment.entity_type, attachment.entity_id,
        {"attachment_id": str(attachment.id), "filename": attachment.filename},
    )
    await db.commit()
    await db.refresh(attachment)
    return attachment


@router.get("/projects/{project_id}/board/attachments/{attachment_id}/download", response_model=AttachmentDownload)
async def download_attachment(
    project_id: UUID,
    attachment_id: UUID,
    inline: bool = Query(False),
    ctx: ScopeContext = Depends(require_permission("board:read")),
    db: AsyncSession = Depends(get_db),
) -> AttachmentDownload:
    """A presigned S3 URL for the file -- the only way its content is ever
    served. Forced to download by default; ``inline`` is the UI's explicit
    "Open" for an HTML report, which then renders on the bucket's own host,
    never Studio's origin, so its scripts get no Studio session."""
    _require_bucket()
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    attachment = await _get_attachment(db, board, attachment_id)
    if attachment.status != "uploaded":
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Attachment not found")
    # Inline only for what "Open" is for -- an HTML report. Everything else
    # (an uploaded SVG included) stays a forced download.
    if inline and attachment.content_type != "text/html":
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Only HTML attachments open inline")
    url = storage.presign_get(
        attachment.s3_key, attachment.filename, PRESIGN_TTL_SECONDS,
        inline_as=attachment.content_type if inline else None,
    )
    return AttachmentDownload(url=url, expires_in=PRESIGN_TTL_SECONDS)


@router.delete("/projects/{project_id}/board/attachments/{attachment_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_attachment(
    project_id: UUID,
    attachment_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> None:
    """Soft-deletes the row (so it can, in principle, still be reasoned
    about/restored later) but the underlying S3 object is genuinely removed
    immediately -- keeping the file itself around isn't free, and there's no
    restore UI yet to make that trade-off worthwhile.

    A person's action only: an agent adds files but never takes one away (the
    S3 object goes for good), like board_mcp.py's lack of delete tools."""
    if ctx.board_token_id is not None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Only a person can delete attachments")
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    attachment = await _get_attachment(db, board, attachment_id)
    if attachment.entity_type == "comment" and not await _is_comment_author(
        db, board, ctx, await _live_comment(db, board, attachment.entity_id)
    ):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="You can only remove files from your own comments")
    await storage.delete_object(attachment.s3_key)
    attachment.deleted_at = utc_now()
    await service.write_event(
        db, board, ctx.user_id, "attachment.deleted", attachment.entity_type, attachment.entity_id,
        {"attachment_id": str(attachment.id), "filename": attachment.filename},
    )
    await db.commit()


# ── Approvals (an agent asks a human; the answer comes back through Slack) ──
#
# The agent files a request and polls it. The request is posted to the
# organisation's Slack channel with Approve / Reject buttons (slack.py handles
# the press). Without a Slack connection there is nobody to ask, so filing one is
# refused with 409 rather than left pending forever -- the agent should then put
# the question to its user in the conversation instead.


@router.post(
    "/projects/{project_id}/board/approvals", response_model=ApprovalRead, status_code=status.HTTP_201_CREATED
)
async def request_approval(
    project_id: UUID,
    payload: ApprovalCreate,
    ctx: ScopeContext = Depends(require_permission("board:write")),
    db: AsyncSession = Depends(get_db),
) -> ApprovalRequest:
    from .. import slack, slack_notify  # deferred: slack.py imports this package's models

    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    if not slack_client.configured():
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Slack is not configured for this deployment.")
    connection = await slack_notify.connection_for(db, board.account_id)
    if connection is None or not connection.channel_id:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This organisation has no Slack channel to ask in. Ask the user directly instead.",
        )
    approval = ApprovalRequest(
        board_id=board.id,
        account_id=board.account_id,
        requested_by=ctx.user_id,
        summary=payload.summary.strip(),
        detail=payload.detail.strip(),
        channel_id=connection.channel_id,
    )
    db.add(approval)
    await db.flush()
    try:
        approval.message_ts = await slack_client.post_message(
            slack_client.decrypt_token(connection.bot_token),
            connection.channel_id,
            f"Approval needed: {approval.summary}",
            slack.approval_blocks(approval, project.name),
        )
    except slack_client.SlackError as exc:
        # Nothing was asked, so nothing is left pending.
        await db.rollback()
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc
    await db.commit()
    return approval


@router.get("/projects/{project_id}/board/approvals/{approval_id}", response_model=ApprovalRead)
async def read_approval(
    project_id: UUID,
    approval_id: UUID,
    ctx: ScopeContext = Depends(require_permission("board:read")),
    db: AsyncSession = Depends(get_db),
) -> ApprovalRequest:
    project = await get_project(db, project_id, ctx)
    board = await _board(db, project, ctx)
    approval = (
        await db.execute(
            select(ApprovalRequest).where(ApprovalRequest.id == approval_id, ApprovalRequest.board_id == board.id)
        )
    ).scalar_one_or_none()
    if approval is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Approval not found")
    return approval

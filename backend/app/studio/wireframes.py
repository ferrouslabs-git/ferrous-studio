"""Wireframe routes: the studio document (name, interface type, personas,
user types) and
everything that hangs off it -- pages, op batches and version snapshots."""
import hashlib
import json
from datetime import timedelta
from typing import Any
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.responses import JSONResponse
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.database import get_db
from app.auth.security import require_permission
from app.auth.security.scope_context import ScopeContext

from .audit import record_event, record_page_edit
from .catalog import get_catalog, normalise_legacy_elements
from .common import (
    FIRST_POS,
    SHELL_REGION_LABEL,
    default_page_document,
    get_project,
    get_project_page,
    get_wireframe,
    get_wireframe_page,
    get_writable_project,
    mint_page_numbers,
    next_pos,
)
from .common import require_studio_permission
from .datasets import merged_dataset_reads
from .models import (
    Persona,
    Project,
    ProjectOpBatch,
    ProjectPage,
    ProjectVersion,
    UseCaseActor,
    Wireframe,
    WireframeActor,
    WireframePersona,
    utc_now,
)
from .ops import OpConflict, OpError, PageState, apply_batch, export_page, import_page, remap_page_ids
from .positions import key_after
from .schemas import (
    is_page_width,
    OpBatchRequest,
    OpBatchResponse,
    PageCreate,
    PageRead,
    PageUsage,
    ProjectPageSummary,
    VersionCopy,
    VersionCreate,
    VersionDetail,
    VersionPreview,
    VersionRead,
    WireframeActorsUpdate,
    WireframeCreate,
    WireframeDetail,
    WireframePersonasUpdate,
    WireframeRead,
    WireframeUpdate,
)

router = APIRouter()

OP_BATCH_RETENTION = timedelta(hours=24)
INTERFACE_TYPES = {"desktop", "tablet", "tablet_landscape", "mobile"}


# ── Helpers (also used by projects.py for the project-wide export) ───────────


async def wireframe_pages(db: AsyncSession, wireframe: Wireframe) -> list[ProjectPage]:
    result = await db.execute(
        select(ProjectPage)
        .where(ProjectPage.wireframe_id == wireframe.id, ProjectPage.account_id == wireframe.account_id)
        .order_by(ProjectPage.pos.asc())
    )
    return list(result.scalars().all())


async def wireframe_personas(db: AsyncSession, wireframe: Wireframe) -> list[UUID]:
    result = await db.execute(
        select(WireframePersona.persona_id).where(
            WireframePersona.wireframe_id == wireframe.id,
            WireframePersona.account_id == wireframe.account_id,
        )
    )
    return list(result.scalars().all())


async def wireframe_actors(db: AsyncSession, wireframe: Wireframe) -> list[UUID]:
    result = await db.execute(
        select(WireframeActor.actor_id).where(
            WireframeActor.wireframe_id == wireframe.id,
            WireframeActor.account_id == wireframe.account_id,
        )
    )
    return list(result.scalars().all())


async def _links_by_wireframe(db: AsyncSession, project: Project, link_model, target_col) -> dict[UUID, list[UUID]]:
    """One query for every (wireframe, linked id) pair in the project, for the
    list view -- avoids a query per wireframe."""
    result = await db.execute(
        select(link_model.wireframe_id, target_col)
        .join(Wireframe, Wireframe.id == link_model.wireframe_id)
        .where(Wireframe.project_id == project.id, link_model.account_id == project.account_id)
    )
    out: dict[UUID, list[UUID]] = {}
    for wireframe_id, linked_id in result.all():
        out.setdefault(wireframe_id, []).append(linked_id)
    return out


def _read(wireframe: Wireframe, persona_ids: list[UUID], actor_ids: list[UUID]) -> WireframeRead:
    return WireframeRead(
        id=wireframe.id,
        project_id=wireframe.project_id,
        name=wireframe.name,
        interface_type=wireframe.interface_type,
        page_width=wireframe.page_width,
        status=wireframe.status,
        pos=wireframe.pos,
        landing_page_id=wireframe.landing_page_id,
        persona_ids=persona_ids,
        actor_ids=actor_ids,
        created_at=wireframe.created_at,
        updated_at=wireframe.updated_at,
    )


async def _read_current(db: AsyncSession, wireframe: Wireframe) -> WireframeRead:
    return _read(wireframe, await wireframe_personas(db, wireframe), await wireframe_actors(db, wireframe))


async def list_wireframe_reads(db: AsyncSession, project: Project) -> list[WireframeRead]:
    result = await db.execute(
        select(Wireframe)
        .where(Wireframe.project_id == project.id, Wireframe.account_id == project.account_id)
        .order_by(Wireframe.pos.asc())
    )
    personas = await _links_by_wireframe(db, project, WireframePersona, WireframePersona.persona_id)
    actors = await _links_by_wireframe(db, project, WireframeActor, WireframeActor.actor_id)
    return [_read(w, personas.get(w.id, []), actors.get(w.id, [])) for w in result.scalars().all()]


async def _detail(db: AsyncSession, wireframe: Wireframe) -> WireframeDetail:
    return WireframeDetail(
        **(await _read_current(db, wireframe)).model_dump(),
        pages=await wireframe_pages(db, wireframe),
    )


def state_of(page: ProjectPage) -> PageState:
    return PageState(
        name=page.name,
        route=page.route,
        pos=page.pos,
        document=page.document or {},
        entity_versions=page.entity_versions or {},
        version=page.version,
        placement=page.placement,
        presentation=page.presentation,
    )


def assemble_wireframe_export(
    project: Project,
    wireframe: Wireframe,
    personas: list[Persona],
    actors: list[UseCaseActor],
    pages: list[ProjectPage],
    datasets: list[dict[str, Any]],
) -> dict[str, Any]:
    """The export envelope the legacy builder produced with Copy JSON, plus the
    wireframe's own metadata. ``datasets`` resolves the dataset ids element
    data may reference (an element's ``data.dataset``)."""
    return {
        "schemaVersion": project.schema_version,
        "projectId": str(project.id),
        "projectName": project.name,
        "wireframeId": str(wireframe.id),
        "wireframeName": wireframe.name,
        "interfaceType": wireframe.interface_type,
        "pageWidth": wireframe.page_width,
        "landingPageId": str(wireframe.landing_page_id) if wireframe.landing_page_id else None,
        "personas": [{"id": str(p.id), "name": p.name, "role": p.role} for p in personas],
        "userTypes": [{"id": str(a.id), "name": a.name, "description": a.description} for a in actors],
        "customComponents": project.custom_components or [],
        "datasets": datasets,
        "pages": _current_scheme([export_page(str(p.id), state_of(p)) for p in sorted(pages, key=lambda p: p.pos)]),
    }


def _current_scheme(pages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Exported pages in today's element scheme (FS-REQ-84): stored documents
    are migrated lazily by the editor, so a page nobody has opened since can
    still carry retired shapes or data.shape -- an agent reading it back must
    not learn the old vocabulary from it."""
    normalise_legacy_elements(pages, get_catalog())
    return pages


async def dataset_export_payload(db: AsyncSession, project: Project) -> list[dict[str, Any]]:
    """The project's bindable datasets as plain export dicts."""
    return [
        {"id": str(d.id), "name": d.name, "kind": d.kind, "values": d.values, "scope": d.scope}
        for d in await merged_dataset_reads(db, project)
    ]


async def _linked_personas(db: AsyncSession, wireframe: Wireframe) -> list[Persona]:
    result = await db.execute(
        select(Persona)
        .join(WireframePersona, WireframePersona.persona_id == Persona.id)
        .where(WireframePersona.wireframe_id == wireframe.id, Persona.account_id == wireframe.account_id)
        .order_by(Persona.pos.asc())
    )
    return list(result.scalars().all())


async def linked_actors(db: AsyncSession, wireframe: Wireframe) -> list[UseCaseActor]:
    result = await db.execute(
        select(UseCaseActor)
        .join(WireframeActor, WireframeActor.actor_id == UseCaseActor.id)
        .where(WireframeActor.wireframe_id == wireframe.id, UseCaseActor.account_id == wireframe.account_id)
        .order_by(UseCaseActor.pos.asc())
    )
    return list(result.scalars().all())


async def _snapshot(
    db: AsyncSession, project: Project, wireframe: Wireframe, reason: str, user_id: UUID, label: str | None = None
) -> None:
    db.add(
        ProjectVersion(
            project_id=project.id,
            wireframe_id=wireframe.id,
            account_id=project.account_id,
            snapshot=assemble_wireframe_export(
                project,
                wireframe,
                await _linked_personas(db, wireframe),
                await linked_actors(db, wireframe),
                await wireframe_pages(db, wireframe),
                await dataset_export_payload(db, project),
            ),
            label=label,
            reason=reason,
            created_by=user_id,
        )
    )


async def _set_personas(db: AsyncSession, project: Project, wireframe: Wireframe, persona_ids: list[UUID]) -> None:
    wanted = list(dict.fromkeys(persona_ids))  # de-duplicate, keep order
    if wanted:
        found = set(
            (
                await db.execute(
                    select(Persona.id).where(
                        Persona.id.in_(wanted),
                        Persona.project_id == project.id,
                        Persona.account_id == project.account_id,
                    )
                )
            ).scalars()
        )
        missing = [str(pid) for pid in wanted if pid not in found]
        if missing:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=f"Personas not in this project: {', '.join(missing)}",
            )
    await db.execute(delete(WireframePersona).where(WireframePersona.wireframe_id == wireframe.id))
    for pid in wanted:
        db.add(WireframePersona(wireframe_id=wireframe.id, persona_id=pid, account_id=project.account_id))


async def _set_actors(db: AsyncSession, project: Project, wireframe: Wireframe, actor_ids: list[UUID]) -> None:
    """Replace the wireframe's user types. Every id must be an actor of this
    project, otherwise 422 -- the FK alone would only reject ids that don't
    exist anywhere."""
    wanted = list(dict.fromkeys(actor_ids))
    if wanted:
        found = set(
            (
                await db.execute(
                    select(UseCaseActor.id).where(
                        UseCaseActor.id.in_(wanted),
                        UseCaseActor.project_id == project.id,
                        UseCaseActor.account_id == project.account_id,
                    )
                )
            ).scalars()
        )
        missing = [str(aid) for aid in wanted if aid not in found]
        if missing:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=f"User types not in this project: {', '.join(missing)}",
            )
    await db.execute(delete(WireframeActor).where(WireframeActor.wireframe_id == wireframe.id))
    for aid in wanted:
        db.add(WireframeActor(wireframe_id=wireframe.id, actor_id=aid, account_id=project.account_id))


# ── Wireframes ──────────────────────────────────────────────────────────────


@router.get("/projects/{project_id}/wireframes", response_model=list[WireframeRead])
async def list_wireframes(
    project_id: UUID,
    ctx: ScopeContext = Depends(require_studio_permission("data:read")),
    db: AsyncSession = Depends(get_db),
):
    project = await get_project(db, project_id, ctx)
    return await list_wireframe_reads(db, project)


@router.post("/projects/{project_id}/wireframes", response_model=WireframeDetail, status_code=status.HTTP_201_CREATED)
async def create_wireframe(
    project_id: UUID,
    payload: WireframeCreate,
    ctx: ScopeContext = Depends(require_permission("data:write")),
    db: AsyncSession = Depends(get_db),
):
    project = await get_writable_project(db, project_id, ctx)
    wireframe = Wireframe(
        project_id=project.id,
        account_id=project.account_id,
        name=payload.name,
        interface_type=payload.interface_type,
        page_width=payload.page_width,
        pos=payload.pos or await next_pos(db, Wireframe, Wireframe.project_id == project.id),
        created_by=ctx.user_id,
    )
    db.add(wireframe)
    await db.flush()
    await _set_personas(db, project, wireframe, payload.persona_ids)
    await _set_actors(db, project, wireframe, payload.actor_ids)
    [number] = await mint_page_numbers(db, project)
    db.add(
        ProjectPage(
            id=uuid4(),
            project_id=project.id,
            wireframe_id=wireframe.id,
            account_id=project.account_id,
            number=number,
            name="Home",
            route="/",
            pos=FIRST_POS,
            document=default_page_document(SHELL_REGION_LABEL),
            entity_versions={},
            version=0,
        )
    )
    project.updated_at = utc_now()
    await db.commit()
    await db.refresh(wireframe)
    return await _detail(db, wireframe)


@router.get("/projects/{project_id}/wireframes/{wireframe_id}", response_model=WireframeDetail)
async def get_wireframe_detail(
    project_id: UUID,
    wireframe_id: UUID,
    ctx: ScopeContext = Depends(require_studio_permission("data:read")),
    db: AsyncSession = Depends(get_db),
):
    project = await get_project(db, project_id, ctx)
    return await _detail(db, await get_wireframe(db, project, wireframe_id))


@router.patch("/projects/{project_id}/wireframes/{wireframe_id}", response_model=WireframeRead)
async def update_wireframe(
    project_id: UUID,
    wireframe_id: UUID,
    payload: WireframeUpdate,
    ctx: ScopeContext = Depends(require_permission("data:write")),
    db: AsyncSession = Depends(get_db),
):
    project = await get_writable_project(db, project_id, ctx)
    wireframe = await get_wireframe(db, project, wireframe_id)
    old_name, old_status = wireframe.name, wireframe.status
    updates = payload.model_dump(exclude_unset=True)
    # landing_page_id is nullable by design: an explicit null reverts to the
    # automatic (nav-driven) landing, so it must not fall through the
    # None-means-absent loop below. A non-null id must be a page of this
    # wireframe.
    if "landing_page_id" in updates:
        landing = updates.pop("landing_page_id")
        if landing is not None:
            await get_wireframe_page(db, ctx, wireframe.id, landing)
        wireframe.landing_page_id = landing
    for field_name, value in updates.items():
        if value is not None:
            setattr(wireframe, field_name, value)
    if wireframe.name != old_name:
        await record_event(
            db,
            project=project,
            wireframe=wireframe,
            user_id=ctx.user_id,
            event="wireframe_renamed",
            detail={"old_name": old_name, "new_name": wireframe.name},
        )
    if wireframe.status != old_status:
        await record_event(
            db,
            project=project,
            wireframe=wireframe,
            user_id=ctx.user_id,
            event="wireframe_archived" if wireframe.status == "archived" else "wireframe_restored",
        )
    project.updated_at = utc_now()
    await db.commit()
    await db.refresh(wireframe)
    return await _read_current(db, wireframe)


@router.put("/projects/{project_id}/wireframes/{wireframe_id}/personas", response_model=WireframeRead)
async def replace_wireframe_personas(
    project_id: UUID,
    wireframe_id: UUID,
    payload: WireframePersonasUpdate,
    ctx: ScopeContext = Depends(require_permission("data:write")),
    db: AsyncSession = Depends(get_db),
):
    project = await get_writable_project(db, project_id, ctx)
    wireframe = await get_wireframe(db, project, wireframe_id)
    await _set_personas(db, project, wireframe, payload.persona_ids)
    wireframe.updated_at = utc_now()
    await db.commit()
    await db.refresh(wireframe)
    return await _read_current(db, wireframe)


@router.put("/projects/{project_id}/wireframes/{wireframe_id}/actors", response_model=WireframeRead)
async def replace_wireframe_actors(
    project_id: UUID,
    wireframe_id: UUID,
    payload: WireframeActorsUpdate,
    ctx: ScopeContext = Depends(require_permission("data:write")),
    db: AsyncSession = Depends(get_db),
):
    project = await get_writable_project(db, project_id, ctx)
    wireframe = await get_wireframe(db, project, wireframe_id)
    await _set_actors(db, project, wireframe, payload.actor_ids)
    wireframe.updated_at = utc_now()
    await db.commit()
    await db.refresh(wireframe)
    return await _read_current(db, wireframe)


@router.delete("/projects/{project_id}/wireframes/{wireframe_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_wireframe(
    project_id: UUID,
    wireframe_id: UUID,
    ctx: ScopeContext = Depends(require_permission("data:write")),
    db: AsyncSession = Depends(get_db),
) -> None:
    project = await get_writable_project(db, project_id, ctx)
    wireframe = await get_wireframe(db, project, wireframe_id)
    # Hard delete is only offered on archived wireframes -- archiving first is
    # the safety latch, and the API enforces what the UI promises.
    if wireframe.status != "archived":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Only archived wireframes can be deleted. Archive it first.",
        )
    await db.delete(wireframe)
    project.updated_at = utc_now()
    await db.commit()


@router.get("/projects/{project_id}/wireframes/{wireframe_id}/export")
async def export_wireframe(
    project_id: UUID,
    wireframe_id: UUID,
    # Board tokens too (require_studio_permission), unlike the page routes
    # below: this is the only read that returns a page's actual content, and
    # its counterpart /import is already board-token writable. Without it an
    # agent could replace every page of a wireframe and never read one back
    # -- including the one it had just written.
    ctx: ScopeContext = Depends(require_studio_permission("data:read")),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    project = await get_project(db, project_id, ctx)
    wireframe = await get_wireframe(db, project, wireframe_id)
    return assemble_wireframe_export(
        project,
        wireframe,
        await _linked_personas(db, wireframe),
        await linked_actors(db, wireframe),
        await wireframe_pages(db, wireframe),
        await dataset_export_payload(db, project),
    )


# ── Pages ───────────────────────────────────────────────────────────────────
# The page fetcher lives in common.py (get_wireframe_page) so annotations.py
# can share it.


@router.get("/projects/{project_id}/wireframes/{wireframe_id}/pages/{page_id}", response_model=PageRead)
async def get_page(
    project_id: UUID,
    wireframe_id: UUID,
    page_id: UUID,
    ctx: ScopeContext = Depends(require_permission("data:read")),
    db: AsyncSession = Depends(get_db),
) -> ProjectPage:
    project = await get_project(db, project_id, ctx)
    wireframe = await get_wireframe(db, project, wireframe_id)
    return await get_wireframe_page(db, ctx, wireframe.id, page_id)


@router.post(
    "/projects/{project_id}/wireframes/{wireframe_id}/pages",
    response_model=PageRead,
    status_code=status.HTTP_201_CREATED,
)
async def create_page(
    project_id: UUID,
    wireframe_id: UUID,
    payload: PageCreate,
    ctx: ScopeContext = Depends(require_permission("data:write")),
    db: AsyncSession = Depends(get_db),
) -> ProjectPage:
    project = await get_writable_project(db, project_id, ctx)
    wireframe = await get_wireframe(db, project, wireframe_id)
    [number] = await mint_page_numbers(db, project)
    page = ProjectPage(
        id=payload.id or uuid4(),
        project_id=project.id,
        wireframe_id=wireframe.id,
        account_id=project.account_id,
        number=number,
        name=payload.name,
        route=payload.route,
        pos=payload.pos,
        placement=payload.placement.model_dump(mode="json") if payload.placement else None,
        presentation=payload.presentation,
        document=payload.document if payload.document is not None else default_page_document(),
        entity_versions={},
        version=0,
    )
    db.add(page)
    await record_event(
        db,
        project=project,
        wireframe=wireframe,
        user_id=ctx.user_id,
        event="page_added",
        page_id=page.id,
        detail={"page_name": page.name},
    )
    wireframe.updated_at = utc_now()
    project.updated_at = utc_now()
    await db.commit()
    await db.refresh(page)
    return page


@router.delete(
    "/projects/{project_id}/wireframes/{wireframe_id}/pages/{page_id}", status_code=status.HTTP_204_NO_CONTENT
)
async def delete_page(
    project_id: UUID,
    wireframe_id: UUID,
    page_id: UUID,
    ctx: ScopeContext = Depends(require_permission("data:write")),
    db: AsyncSession = Depends(get_db),
) -> None:
    project = await get_writable_project(db, project_id, ctx)
    wireframe = await get_wireframe(db, project, wireframe_id)
    page = await get_wireframe_page(db, ctx, wireframe.id, page_id)
    await record_event(
        db,
        project=project,
        wireframe=wireframe,
        user_id=ctx.user_id,
        event="page_deleted",
        page_id=page.id,
        detail={"page_name": page.name},
    )
    await db.delete(page)
    if wireframe.landing_page_id == page.id:
        wireframe.landing_page_id = None
    wireframe.updated_at = utc_now()
    await db.commit()


# ── Shared pages ────────────────────────────────────────────────────────────
# A link may point at a page of any wireframe in the project, so the studio
# lists, fetches and edits pages project-wide. Same table and account as the
# wireframe routes, so RLS needs nothing new.


@router.get("/projects/{project_id}/pages", response_model=list[ProjectPageSummary])
async def list_project_pages(
    project_id: UUID,
    ctx: ScopeContext = Depends(require_permission("data:read")),
    db: AsyncSession = Depends(get_db),
) -> list[ProjectPageSummary]:
    project = await get_project(db, project_id, ctx)
    rows = await db.execute(
        select(ProjectPage, Wireframe)
        .join(Wireframe, Wireframe.id == ProjectPage.wireframe_id)
        .where(ProjectPage.project_id == project.id, ProjectPage.account_id == project.account_id)
        .order_by(Wireframe.pos.asc(), ProjectPage.pos.asc())
    )
    return [
        ProjectPageSummary(
            id=page.id,
            number=page.number,
            name=page.name,
            route=page.route,
            pos=page.pos,
            placement=page.placement,
            presentation=page.presentation,
            version=page.version,
            wireframe_id=wireframe.id,
            wireframe_name=wireframe.name,
            wireframe_status=wireframe.status,
            regions=region_summaries(page.document),
        )
        for page, wireframe in rows.all()
    ]


def region_summaries(document: Any) -> list[dict[str, Any]]:
    """A page's regions in reading order, each with the name the studio shows
    for it (its label, else "Region n" -- regionDisplayName in tree.ts) and its
    number within the page. A region not yet numbered is given the number the
    studio's read-time migration will give it (numberRegions in tree.ts):
    after the highest present, in reading order -- keep the two in step."""
    out: list[dict[str, Any]] = []

    def walk(node: Any) -> None:
        if not isinstance(node, dict):
            return
        if node.get("kind") == "region":
            label = node.get("label")
            name = label if isinstance(label, str) and label else f"Region {len(out) + 1}"
            num = node.get("num")
            valid = isinstance(num, int) and not isinstance(num, bool) and num > 0
            out.append({"id": str(node.get("id")), "label": name, "num": num if valid else None})
        for child in node.get("children") or []:
            walk(child)

    walk(document.get("root") if isinstance(document, dict) else None)
    seen: set[int] = set()
    for region in out:
        # A repeated number (a copied region) counts as missing after the first.
        if region["num"] in seen:
            region["num"] = None
        elif region["num"] is not None:
            seen.add(region["num"])
    top = max(seen, default=0)
    for region in out:
        if region["num"] is None:
            top += 1
            region["num"] = top
    return out


@router.get("/projects/{project_id}/pages/{page_id}", response_model=PageRead)
async def get_shared_page(
    project_id: UUID,
    page_id: UUID,
    ctx: ScopeContext = Depends(require_permission("data:read")),
    db: AsyncSession = Depends(get_db),
) -> ProjectPage:
    project = await get_project(db, project_id, ctx)
    return await get_project_page(db, ctx, project.id, page_id)


def links_to(document: Any, page_id: str) -> bool:
    """Whether any link in ``document`` targets ``page_id`` (scalar or array
    entries of a component's ``props.links``)."""
    if isinstance(document, dict):
        links = document.get("links")
        if isinstance(links, dict):
            for entry in links.values():
                for item in entry if isinstance(entry, list) else [entry]:
                    if isinstance(item, dict) and str(item.get("pageId")) == page_id:
                        return True
        return any(links_to(value, page_id) for value in document.values())
    if isinstance(document, list):
        return any(links_to(value, page_id) for value in document)
    return False


async def page_usages(
    db: AsyncSession, project: Project, page_ids: list[UUID], exclude_wireframe: UUID
) -> list[PageUsage]:
    """Pages outside ``exclude_wireframe`` whose links target any of
    ``page_ids``. The text match narrows the scan in SQL; ``links_to``
    confirms each hit really is a link."""
    targets = [str(pid) for pid in page_ids]
    if not targets:
        return []
    rows = await db.execute(
        select(ProjectPage, Wireframe)
        .join(Wireframe, Wireframe.id == ProjectPage.wireframe_id)
        .where(
            ProjectPage.project_id == project.id,
            ProjectPage.account_id == project.account_id,
            ProjectPage.wireframe_id != exclude_wireframe,
        )
        .order_by(Wireframe.pos.asc(), ProjectPage.pos.asc())
    )
    usages: list[PageUsage] = []
    for row, wireframe in rows.all():
        text = json.dumps(row.document)
        if any(t in text and links_to(row.document, t) for t in targets):
            usages.append(
                PageUsage(page_id=row.id, page_name=row.name, wireframe_id=wireframe.id, wireframe_name=wireframe.name)
            )
    return usages


@router.get("/projects/{project_id}/pages/{page_id}/usages", response_model=list[PageUsage])
async def list_page_usages(
    project_id: UUID,
    page_id: UUID,
    ctx: ScopeContext = Depends(require_permission("data:read")),
    db: AsyncSession = Depends(get_db),
) -> list[PageUsage]:
    """Where a page is used from other wireframes -- the delete-page warning."""
    project = await get_project(db, project_id, ctx)
    page = await get_project_page(db, ctx, project.id, page_id)
    return await page_usages(db, project, [page.id], page.wireframe_id)


@router.get("/projects/{project_id}/wireframes/{wireframe_id}/usages", response_model=list[PageUsage])
async def list_wireframe_usages(
    project_id: UUID,
    wireframe_id: UUID,
    ctx: ScopeContext = Depends(require_permission("data:read")),
    db: AsyncSession = Depends(get_db),
) -> list[PageUsage]:
    """Where any of a wireframe's pages is used from other wireframes -- the
    delete-wireframe warning."""
    project = await get_project(db, project_id, ctx)
    wireframe = await get_wireframe(db, project, wireframe_id)
    pages = await wireframe_pages(db, wireframe)
    return await page_usages(db, project, [p.id for p in pages], wireframe.id)


# ── Ops ─────────────────────────────────────────────────────────────────────


def _request_hash(payload: OpBatchRequest) -> str:
    body = payload.model_dump(mode="json", exclude={"client_batch_id"})
    return hashlib.sha256(json.dumps(body, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


@router.post("/projects/{project_id}/wireframes/{wireframe_id}/ops", response_model=OpBatchResponse)
async def apply_op_batch(
    project_id: UUID,
    wireframe_id: UUID,
    payload: OpBatchRequest,
    ctx: ScopeContext = Depends(require_permission("data:write")),
    db: AsyncSession = Depends(get_db),
):
    project = await get_writable_project(db, project_id, ctx)
    wireframe = await get_wireframe(db, project, wireframe_id)
    request_hash = _request_hash(payload)

    # Idempotency: a retry of a batch that already landed (or already failed)
    # gets the stored answer. Same key with a different payload is a client bug.
    existing = (
        await db.execute(
            select(ProjectOpBatch).where(
                ProjectOpBatch.project_id == project.id,
                ProjectOpBatch.client_batch_id == payload.client_batch_id,
            )
        )
    ).scalar_one_or_none()
    if existing is not None:
        if existing.request_hash != request_hash:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="client_batch_id was already used with a different payload",
            )
        return JSONResponse(status_code=existing.status_code, content=existing.response)

    # The page may be shared from another wireframe of the project: the edit
    # lands on it (and shows wherever it is used), and its history -- audit,
    # updated_at -- belongs to its home wireframe, not the one editing it.
    page = await get_project_page(db, ctx, project.id, payload.page_id, lock=True)
    home = wireframe if page.wireframe_id == wireframe.id else await get_wireframe(db, project, page.wireframe_id)

    ops = [op.model_dump(mode="json") for op in payload.ops]
    try:
        result = apply_batch(state_of(page), ops, payload.base_version)
    except OpConflict as conflict:
        response = {
            "detail": "conflict",
            "page_id": str(page.id),
            "version": conflict.version,
            "conflicts": conflict.conflicts,
        }
        await _record_batch(db, project, wireframe, payload, request_hash, status.HTTP_409_CONFLICT, response)
        await db.commit()
        return JSONResponse(status_code=status.HTTP_409_CONFLICT, content=response)
    except OpError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)) from exc

    new = result.page
    old_name = page.name
    page.name = new.name
    page.route = new.route
    page.pos = new.pos
    page.presentation = new.presentation
    page.document = new.document  # new object, so SQLAlchemy sees the change
    page.entity_versions = new.entity_versions
    page.version = new.version
    page.updated_at = utc_now()
    home.updated_at = utc_now()
    project.updated_at = utc_now()

    # Renames arrive as ordinary set ops, so the old/new state comparison is
    # the rename detector; the batch still counts in the coalesced session.
    if page.name != old_name:
        await record_event(
            db,
            project=project,
            wireframe=home,
            user_id=ctx.user_id,
            event="page_renamed",
            page_id=page.id,
            detail={"old_name": old_name, "new_name": page.name},
        )
    await record_page_edit(
        db, project=project, wireframe=home, user_id=ctx.user_id, page_id=page.id, page_name=page.name
    )

    response = {"page_id": str(page.id), "version": page.version}
    await _record_batch(db, project, wireframe, payload, request_hash, status.HTTP_200_OK, response)
    await db.commit()
    return response


async def _record_batch(
    db: AsyncSession,
    project: Project,
    wireframe: Wireframe,
    payload: OpBatchRequest,
    request_hash: str,
    status_code: int,
    response: dict[str, Any],
) -> None:
    db.add(
        ProjectOpBatch(
            project_id=project.id,
            wireframe_id=wireframe.id,
            account_id=project.account_id,
            client_batch_id=payload.client_batch_id,
            request_hash=request_hash,
            status_code=status_code,
            response=response,
        )
    )
    # Prune this project's records past the retention window; cheap with the
    # (account_id, applied_at) index and keeps the table from growing unbounded.
    await db.execute(
        delete(ProjectOpBatch).where(
            ProjectOpBatch.project_id == project.id,
            ProjectOpBatch.applied_at < utc_now() - OP_BATCH_RETENTION,
        )
    )


# ── Versions ────────────────────────────────────────────────────────────────


@router.get("/projects/{project_id}/wireframes/{wireframe_id}/versions", response_model=list[VersionRead])
async def list_versions(
    project_id: UUID,
    wireframe_id: UUID,
    ctx: ScopeContext = Depends(require_permission("data:read")),
    db: AsyncSession = Depends(get_db),
) -> list[ProjectVersion]:
    project = await get_project(db, project_id, ctx)
    wireframe = await get_wireframe(db, project, wireframe_id)
    result = await db.execute(
        select(ProjectVersion)
        .where(ProjectVersion.wireframe_id == wireframe.id, ProjectVersion.account_id == ctx.scope_id)
        .order_by(ProjectVersion.created_at.desc())
        .limit(200)
    )
    return list(result.scalars().all())


@router.post(
    "/projects/{project_id}/wireframes/{wireframe_id}/versions",
    response_model=VersionRead,
    status_code=status.HTTP_201_CREATED,
)
async def create_version(
    project_id: UUID,
    wireframe_id: UUID,
    payload: VersionCreate,
    ctx: ScopeContext = Depends(require_permission("data:write")),
    db: AsyncSession = Depends(get_db),
) -> ProjectVersion:
    project = await get_writable_project(db, project_id, ctx)
    wireframe = await get_wireframe(db, project, wireframe_id)
    await _snapshot(db, project, wireframe, "manual", ctx.user_id, payload.label)
    await record_event(
        db,
        project=project,
        wireframe=wireframe,
        user_id=ctx.user_id,
        event="snapshot_saved",
        detail={"label": payload.label},
    )
    await db.commit()
    result = await db.execute(
        select(ProjectVersion)
        .where(ProjectVersion.wireframe_id == wireframe.id)
        .order_by(ProjectVersion.created_at.desc())
        .limit(1)
    )
    return result.scalar_one()


async def _version(
    db: AsyncSession, ctx: ScopeContext, project_id: UUID, wireframe_id: UUID, version_id: UUID
) -> ProjectVersion:
    result = await db.execute(
        select(ProjectVersion).where(
            ProjectVersion.id == version_id,
            ProjectVersion.wireframe_id == wireframe_id,
            ProjectVersion.project_id == project_id,
            ProjectVersion.account_id == ctx.scope_id,
        )
    )
    version = result.scalar_one_or_none()
    if version is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Snapshot not found")
    return version


@router.get(
    "/projects/{project_id}/wireframes/{wireframe_id}/versions/{version_id}", response_model=VersionDetail
)
async def get_version(
    project_id: UUID,
    wireframe_id: UUID,
    version_id: UUID,
    ctx: ScopeContext = Depends(require_permission("data:read")),
    db: AsyncSession = Depends(get_db),
) -> ProjectVersion:
    return await _version(db, ctx, project_id, wireframe_id, version_id)


def _snapshot_pages(version: ProjectVersion) -> list[dict[str, Any]]:
    """The snapshot's pages in export shape, oldest-first as they were saved.
    A snapshot without any is not something to preview, restore or copy."""
    pages = version.snapshot.get("pages") if isinstance(version.snapshot, dict) else None
    if not isinstance(pages, list) or not pages:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Snapshot has no pages")
    return [p for p in pages if isinstance(p, dict)]


def _page_id_of(data: dict[str, Any]) -> UUID:
    """A snapshot page's own id, minting one where the stored value is not a
    UUID (a hand-edited or very old export)."""
    try:
        return UUID(str(data.get("id")))
    except ValueError:
        return uuid4()


def _snapshot_interface_type(snapshot: dict[str, Any], fallback: str) -> str:
    """The interface type the snapshot recorded, falling back to the live one.
    A snapshot is free-form JSON, so anything unrecognisable is ignored rather
    than written back into the column."""
    recorded = snapshot.get("interfaceType")
    return recorded if recorded in INTERFACE_TYPES else fallback


def _snapshot_page_width(snapshot: dict[str, Any], fallback: int) -> int:
    """The page width the snapshot's layouts were drawn at. Snapshots taken
    before wireframes had one fall back to the live width."""
    recorded = snapshot.get("pageWidth")
    return recorded if is_page_width(recorded) else fallback


def _snapshot_landing(version: ProjectVersion, page_ids: set[UUID]) -> UUID | None:
    """The landing page the snapshot pinned, if it is one of these pages. The
    choice travels with the pages it names -- and means nothing without them."""
    try:
        landing = UUID(str(version.snapshot.get("landingPageId")))
    except (ValueError, TypeError):
        return None
    return landing if landing in page_ids else None


@router.get(
    "/projects/{project_id}/wireframes/{wireframe_id}/versions/{version_id}/preview",
    response_model=VersionPreview,
)
async def preview_version(
    project_id: UUID,
    wireframe_id: UUID,
    version_id: UUID,
    ctx: ScopeContext = Depends(require_permission("data:read")),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """A snapshot rebuilt into renderable pages, so preview mode can walk it
    without restoring anything. Read-only by construction: nothing here is
    written back, and the pages carry no version to edit against.

    Project-level state the snapshot also captured (custom components,
    datasets) is deliberately left out -- the live rows are what a restore
    would render against, so the preview uses those too.
    """
    project = await get_project(db, project_id, ctx)
    wireframe = await get_wireframe(db, project, wireframe_id)
    version = await _version(db, ctx, project_id, wireframe_id, version_id)

    pages: list[dict[str, Any]] = []
    pos: str | None = None
    for data in _snapshot_pages(version):
        imported = import_page(data)
        pos = key_after(pos)
        pages.append({"id": _page_id_of(data), "pos": pos, **imported})
    snapshot = version.snapshot
    return {
        "id": version.id,
        "label": version.label,
        "reason": version.reason,
        "created_by": version.created_by,
        "created_at": version.created_at,
        # The snapshot's own copy of the wireframe's chrome: a rename since
        # then must not relabel the history.
        "wireframe_name": str(snapshot.get("wireframeName") or wireframe.name),
        "interface_type": _snapshot_interface_type(snapshot, wireframe.interface_type),
        "page_width": _snapshot_page_width(snapshot, wireframe.page_width),
        "landing_page_id": _snapshot_landing(version, {p["id"] for p in pages}),
        "pages": pages,
    }


@router.post(
    "/projects/{project_id}/wireframes/{wireframe_id}/versions/{version_id}/restore",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def restore_version(
    project_id: UUID,
    wireframe_id: UUID,
    version_id: UUID,
    ctx: ScopeContext = Depends(require_permission("data:write")),
    db: AsyncSession = Depends(get_db),
) -> None:
    """Replace the wireframe's pages with the ones in a saved snapshot.

    Pages keep their snapshot ids so element links and child-page placements
    inside the restored documents still resolve. Project-level state the
    snapshot also captured (custom components, personas, user types) is left
    untouched -- it is shared with the rest of the project.
    """
    project = await get_writable_project(db, project_id, ctx)
    wireframe = await get_wireframe(db, project, wireframe_id)
    version = await _version(db, ctx, project_id, wireframe_id, version_id)
    pages_data = _snapshot_pages(version)

    # The current state becomes an automatic snapshot, so a restore is undoable.
    await _snapshot(db, project, wireframe, "before_restore", ctx.user_id)

    # A page restored under its current id keeps its number; one the
    # snapshot brings back from deletion is numbered afresh.
    numbers: dict[UUID, int] = {}
    for page in await wireframe_pages(db, wireframe):
        numbers[page.id] = page.number
        await db.delete(page)
    await db.flush()  # deletes must land before pages with the same ids are re-inserted
    fresh = iter(
        await mint_page_numbers(db, project, sum(1 for d in pages_data if _page_id_of(d) not in numbers))
    )

    pos: str | None = None
    restored_ids: set[UUID] = set()
    for data in pages_data:
        imported = import_page(data)
        page_id = _page_id_of(data)
        pos = key_after(pos)
        restored_ids.add(page_id)
        db.add(
            ProjectPage(
                id=page_id,
                project_id=project.id,
                wireframe_id=wireframe.id,
                account_id=project.account_id,
                number=numbers[page_id] if page_id in numbers else next(fresh),
                name=imported["name"],
                route=imported["route"],
                pos=pos,
                placement=imported["placement"],
                presentation=imported["presentation"],
                document=imported["document"],
                entity_versions={},
                version=0,
            )
        )
    # Pages keep their ids, so the snapshot's landing choice still resolves.
    wireframe.landing_page_id = _snapshot_landing(version, restored_ids)
    # Element positions only line up at the width they were laid out at.
    wireframe.page_width = _snapshot_page_width(version.snapshot, wireframe.page_width)
    await record_event(
        db,
        project=project,
        wireframe=wireframe,
        user_id=ctx.user_id,
        event="snapshot_restored",
        detail={"label": version.label, "snapshot_created_at": version.created_at.isoformat()},
    )
    wireframe.updated_at = utc_now()
    project.updated_at = utc_now()
    await db.commit()


async def _live_ids(db: AsyncSession, model: Any, project: Project, raw: Any) -> list[UUID]:
    """Of the persona/user-type ids a snapshot recorded, the ones the project
    still has. A link to a since-deleted record is dropped rather than
    rejected: the copy is of the pages, and the links are a nicety."""
    wanted: list[UUID] = []
    for entry in raw if isinstance(raw, list) else []:
        try:
            wanted.append(UUID(str(entry.get("id") if isinstance(entry, dict) else entry)))
        except (ValueError, TypeError):
            continue
    if not wanted:
        return []
    found = set(
        (
            await db.execute(
                select(model.id).where(
                    model.id.in_(wanted), model.project_id == project.id, model.account_id == project.account_id
                )
            )
        ).scalars()
    )
    return [wid for wid in dict.fromkeys(wanted) if wid in found]


async def insert_pages(
    db: AsyncSession,
    project: Project,
    wireframe: Wireframe,
    pages_data: list[dict[str, Any]],
    mapping: dict[str, str],
    keep: frozenset[str] | set[str] = frozenset(),
) -> None:
    """Import each of ``pages_data`` (export-shaped, ids not yet remapped) as
    a fresh ``ProjectPage`` row on ``wireframe``, in array order.

    Shared by ``copy_version_to_wireframe`` and the bundle importer
    (``importing.py``) -- the only two places a whole wireframe's pages are
    ever created at once, generalising "copy a snapshot" into "import a
    bundle" without a second copy of this loop.
    """
    pos: str | None = None
    remapped = remap_page_ids(pages_data, mapping, keep)
    numbers = iter(await mint_page_numbers(db, project, len(remapped)))
    for data in remapped:
        imported = import_page(data)
        page_id = _page_id_of(data)
        pos = key_after(pos)
        db.add(
            ProjectPage(
                id=page_id,
                project_id=project.id,
                wireframe_id=wireframe.id,
                account_id=project.account_id,
                number=next(numbers),
                name=imported["name"],
                route=imported["route"],
                pos=pos,
                placement=imported["placement"],
                presentation=imported["presentation"],
                document=imported["document"],
                entity_versions={},
                version=0,
            )
        )


@router.post(
    "/projects/{project_id}/wireframes/{wireframe_id}/versions/{version_id}/copy",
    response_model=WireframeDetail,
    status_code=status.HTTP_201_CREATED,
)
async def copy_version_to_wireframe(
    project_id: UUID,
    wireframe_id: UUID,
    version_id: UUID,
    payload: VersionCopy,
    ctx: ScopeContext = Depends(require_permission("data:write")),
    db: AsyncSession = Depends(get_db),
) -> WireframeDetail:
    """Create a new wireframe from a snapshot, leaving the original alone.

    Unlike a restore, the copy's pages get fresh ids -- the snapshot's pages
    still exist under the source wireframe -- so every reference to a page id
    (links, child-page placements, the landing choice) is remapped with them.
    The interface type and the persona/user-type links come from the snapshot;
    a link whose record has since been deleted is quietly dropped.
    """
    project = await get_writable_project(db, project_id, ctx)
    source = await get_wireframe(db, project, wireframe_id)
    version = await _version(db, ctx, project_id, wireframe_id, version_id)
    snapshot = version.snapshot
    pages_data = _snapshot_pages(version)
    mapping = {str(data.get("id")): str(uuid4()) for data in pages_data}

    wireframe = Wireframe(
        project_id=project.id,
        account_id=project.account_id,
        name=payload.name,
        interface_type=_snapshot_interface_type(snapshot, source.interface_type),
        page_width=_snapshot_page_width(snapshot, source.page_width),
        pos=await next_pos(db, Wireframe, Wireframe.project_id == project.id),
        created_by=ctx.user_id,
    )
    db.add(wireframe)
    await db.flush()
    await _set_personas(db, project, wireframe, await _live_ids(db, Persona, project, snapshot.get("personas")))
    await _set_actors(db, project, wireframe, await _live_ids(db, UseCaseActor, project, snapshot.get("userTypes")))

    # Links into the project's other wireframes are shared pages, not stale
    # references back into the source: they survive the copy as they are.
    shared = {
        str(pid)
        for pid in (
            await db.execute(
                select(ProjectPage.id).where(
                    ProjectPage.project_id == project.id,
                    ProjectPage.account_id == project.account_id,
                    ProjectPage.wireframe_id.not_in([source.id, wireframe.id]),
                )
            )
        ).scalars()
    }
    await insert_pages(db, project, wireframe, pages_data, mapping, shared)
    # The landing choice is a page id like any other, so it follows the remap.
    landing = mapping.get(str(snapshot.get("landingPageId")))
    wireframe.landing_page_id = UUID(landing) if landing else None

    # Recorded against the source: its history is where someone would look to
    # find out that a copy was taken, and the copy's own log starts empty.
    await record_event(
        db,
        project=project,
        wireframe=source,
        user_id=ctx.user_id,
        event="snapshot_copied",
        detail={
            "label": version.label,
            "snapshot_created_at": version.created_at.isoformat(),
            "wireframe_name": wireframe.name,
            "new_wireframe_id": str(wireframe.id),
        },
    )
    project.updated_at = utc_now()
    await db.commit()
    await db.refresh(wireframe)
    return await _detail(db, wireframe)

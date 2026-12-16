"""Studio ORM models.

A *project* is an analysis workspace inside an organisation. It owns
personas, UML diagrams, uploaded documents and
wireframes. A *wireframe* is its own studio document: its pages, op batches
and version snapshots hang off the wireframe, while the custom component
library stays on the project so every wireframe shares it.

Wireframe storage is one JSONB row *per page*, not one per wireframe.
Postgres cannot partially update JSONB -- any change rewrites and re-TOASTs
the whole value -- and every committed canvas action saves immediately, so the
unit of storage has to stay small.

Every table carries ``account_id`` -- the owning organisation -- even where it
is derivable (and even on the join table), because the row-level-security
policies (see the migration) and the leading index column both key on it. A
table without the policy reads as *empty*, not as an error.
"""
from datetime import datetime, UTC
from uuid import uuid4

from sqlalchemy import (
    BigInteger,
    Boolean,
    Column,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID

from app.database import Base


def utc_now() -> datetime:
    """Naive UTC, matching the auth module's DateTime columns."""
    return datetime.now(UTC).replace(tzinfo=None)


# ── Project ─────────────────────────────────────────────────────────────────


class Project(Base):
    """An analysis workspace inside an organisation. Small; changes rarely.

    A row is also one *version*. Versioning a project deep-copies it and
    everything it owns into a new row, and the two then diverge independently;
    because every child table is keyed by ``project_id`` and policed by RLS on
    ``account_id``, a version needs no new table and no query anywhere has to
    learn about versions. ``lineage_id`` groups the versions of one project (it
    is the root row's own id, so a project that has never been versioned has
    ``lineage_id == id``) and ``parent_project_id`` records which version this
    was copied from -- an adjacency list, since versions branch into a tree
    rather than a line. ``lineage_id`` is redundant with that chain on purpose:
    it makes "every version of this project" one indexed read instead of a
    recursive walk.

    Do not confuse any of this with ``version`` -- the optimistic-concurrency
    counter for ``custom_components`` -- or with ``ProjectVersion``, which is a
    snapshot of a single wireframe.
    """

    __tablename__ = "projects"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    account_id = Column(UUID(as_uuid=True), ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False)
    created_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    name = Column(String(255), nullable=False)
    description = Column(Text, nullable=True)
    rationale = Column(Text, nullable=True)
    # ── The requirements that are not use cases (2026-09-18) ──
    # None of these apply to every project, so all four are nullable and NULL
    # reads as "not asked", not as an answer of "". Both goals are free text:
    # "under 200 ms at the 95th percentile" and "no worse than the manual
    # process" are both real answers, and a number could hold neither.
    physical_setup = Column(Text, nullable=True)
    hosting = Column(Text, nullable=True)
    latency_goal = Column(Text, nullable=True)
    accuracy_goal = Column(Text, nullable=True)
    status = Column(String(20), nullable=False, default="active")
    custom_components = Column(JSONB, nullable=False, default=list)
    schema_version = Column(String(10), nullable=False, default="1.0")
    version = Column(Integer, nullable=False, default=0)  # custom_components concurrency, not the version number
    # Mints project_pages.number (P12): bumped under the project row lock, so
    # page numbers are unique in the project and never reused.
    page_seq = Column(Integer, nullable=False, default=0, server_default="0")
    # ── Versioning ──
    lineage_id = Column(UUID(as_uuid=True), nullable=False)
    parent_project_id = Column(UUID(as_uuid=True), ForeignKey("projects.id", ondelete="SET NULL"), nullable=True)
    version_no = Column(Integer, nullable=False, default=1)
    version_label = Column(String(255), nullable=True)
    # A frozen version: readable, but writes are refused until it is unlocked.
    locked_at = Column(DateTime, nullable=True)
    locked_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    # Idempotency key of the request that created this version: a retry finds
    # the version it already made rather than forking a second one.
    version_key = Column(String(64), nullable=True)
    # -- Linked GitHub repository --
    # Which repository this project's design is being built into. The numeric
    # ``repo_id`` is the durable identity: GitHub lets a repository be renamed
    # or moved between owners, and only the id survives that, so the link
    # follows a rename instead of quietly pointing at nothing. ``repo_full_name``
    # is cached alongside it so the page can render a link without a round trip
    # to GitHub on every load, and is refreshed from GitHub when it drifts.
    #
    # Deliberately no branch. Branches are GitHub's to manage and they move
    # faster than anything we could keep in step with; a branch recorded here
    # would be a second, staler source of truth. Whatever reads or writes this
    # repository later resolves the branch live.
    repo_id = Column(BigInteger, nullable=True)
    repo_full_name = Column(String(255), nullable=True)
    repo_linked_at = Column(DateTime, nullable=True)
    repo_linked_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime, default=utc_now, nullable=False)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now, nullable=False)

    __table_args__ = (
        Index("ix_projects_account_status", "account_id", "status"),
        Index("ix_projects_account_lineage", "account_id", "lineage_id", "version_no"),
    )


class GitHubInstallation(Base):
    """An organisation's GitHub App installation. One row per organisation.

    Deliberately holds no secret. ``installation_id`` is a public identifier --
    on its own it grants nothing, because every token is minted from the App's
    private key, which lives in the environment and never in this table (see
    ``github_client``). So this row can be read, dumped or backed up without
    exposing anyone's code.

    Not project-owned: the connection is made once for the organisation and
    every project in it links to a repository through the same installation.
    That is also why versioning does not copy it -- a version is a copy of a
    project, and the installation is not part of one.

    The cached ``account_login`` and ``account_type`` describe the GitHub
    account the App was installed on. They are convenience only: GitHub remains
    the authority, and a stale copy costs a wrong label, never wrong access.
    """

    __tablename__ = "github_installations"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    # Unique: connecting again replaces the existing row rather than leaving an
    # organisation with two installations and no rule for which one wins.
    account_id = Column(
        UUID(as_uuid=True), ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False, unique=True
    )
    installation_id = Column(BigInteger, nullable=False)
    account_login = Column(String(255), nullable=True)
    account_type = Column(String(32), nullable=True)  # "Organization" or "User"
    repository_selection = Column(String(16), nullable=True)  # "all" or "selected"
    connected_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime, default=utc_now, nullable=False)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now, nullable=False)


class SlackConnection(Base):
    """An organisation's Slack workspace and the channel it posts to. One row
    per organisation.

    Unlike ``GitHubInstallation`` this row *does* hold a secret: Slack hands back
    a long-lived bot token, so ``bot_token`` is Fernet-encrypted with
    ``SLACK_TOKEN_KEY`` (see ``slack_client``) and is never serialised to a
    client. ``channel_id`` is NULL between installing and picking a channel, and
    nothing is posted until it is set.

    Not project-owned, for the same reason as the GitHub connection: it is
    organisation administration, made once, and every project's board events
    flow through it.
    """

    __tablename__ = "slack_connections"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    account_id = Column(
        UUID(as_uuid=True), ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False, unique=True
    )
    team_id = Column(String(32), nullable=False)
    team_name = Column(String(255), nullable=True)
    bot_token = Column(Text, nullable=False)  # encrypted; see slack_client.encrypt_token
    channel_id = Column(String(32), nullable=True)
    channel_name = Column(String(255), nullable=True)
    connected_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime, default=utc_now, nullable=False)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now, nullable=False)


# ── Personas ────────────────────────────────────────────────────────────────


class Persona(Base):
    """A user archetype the project designs for. The list fields are JSONB
    arrays of short strings so the UI can edit them as chips and the LLM
    export can emit them verbatim."""

    __tablename__ = "personas"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    project_id = Column(UUID(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False)
    account_id = Column(UUID(as_uuid=True), nullable=False)
    name = Column(String(255), nullable=False)
    role = Column(String(255), nullable=True)
    primary_interface = Column(String(64), nullable=True)
    traits = Column(JSONB, nullable=False, default=list)
    jobs_to_be_done = Column(JSONB, nullable=False, default=list)
    pain_points = Column(JSONB, nullable=False, default=list)
    feelings = Column(JSONB, nullable=False, default=list)
    notes = Column(Text, nullable=True)
    pos = Column(String(64), nullable=False)
    created_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime, default=utc_now, nullable=False)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now, nullable=False)

    __table_args__ = (Index("ix_personas_account_project", "account_id", "project_id"),)


# ── Datasets ────────────────────────────────────────────────────────────────


class Dataset(Base):
    """A reusable list of representative values a wireframe element (a list
    column, a dropdown) can bind to instead of typing samples by hand.
    ``values`` is a JSONB array of short strings; ``kind`` is the data kind
    the values stand for (the frontend catalogue's DATA_KINDS). Belongs to a
    project, so every wireframe in it shares the list."""

    __tablename__ = "datasets"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    project_id = Column(UUID(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False)
    account_id = Column(UUID(as_uuid=True), nullable=False)
    name = Column(String(255), nullable=False)
    kind = Column(String(24), nullable=False, default="text")
    values = Column(JSONB, nullable=False, default=list)
    # Other words an element label may use for this list (FS-REQ-61).
    match_terms = Column(JSONB, nullable=False, default=list, server_default="[]")
    pos = Column(String(64), nullable=False)
    created_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime, default=utc_now, nullable=False)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now, nullable=False)

    __table_args__ = (Index("ix_datasets_account_project", "account_id", "project_id"),)


class PlatformDataset(Base):
    """A default dataset every project on the platform can use. Managed by
    platform admins; read-only from inside a project. Same value shape as
    ``Dataset`` but no owning organisation, so no RLS."""

    __tablename__ = "platform_datasets"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    name = Column(String(255), nullable=False)
    kind = Column(String(24), nullable=False, default="text")
    values = Column(JSONB, nullable=False, default=list)
    # Other words an element label may use for this list (FS-REQ-61).
    match_terms = Column(JSONB, nullable=False, default=list, server_default="[]")
    pos = Column(String(64), nullable=False)
    created_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime, default=utc_now, nullable=False)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now, nullable=False)


class CloudopsCostSnapshot(Base):
    """One saved run of the AWS cost report (INT-REQ-14). Opening the CloudOps > Costs page reads the
    latest row and makes no AWS call; only an explicit refresh asks Cost Explorer (about a cent a call).
    Platform-wide, so no owning organisation and no RLS, like ``platform_datasets``."""

    __tablename__ = "cloudops_cost_snapshots"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    report = Column(JSONB, nullable=False)
    created_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime, default=utc_now, nullable=False)


class CloudopsAction(Base):
    """Every attempt to change a service from the CloudOps panel (INT-REQ-14, phase 3): who, what, on which
    service, the state before and after, and whether it worked, was refused or failed. Written for refusals
    too, so a blocked attempt on production is on the record. Platform-wide, so no RLS."""

    __tablename__ = "cloudops_actions"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    created_at = Column(DateTime, default=utc_now, nullable=False)
    user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    user_email = Column(String(255), nullable=False)       # kept as text so the record outlives the account
    action = Column(String(32), nullable=False)
    service = Column(String(255), nullable=False)
    params = Column(JSONB, nullable=False, default=dict, server_default="{}")
    before = Column(JSONB, nullable=True)
    after = Column(JSONB, nullable=True)
    status = Column(String(16), nullable=False)             # ok | refused | error
    message = Column(String(500), nullable=True)


# ── Use case model ──────────────────────────────────────────────────────────


class UseCaseActor(Base):
    """A UML actor for the use case diagram: anything outside the system that
    interacts with it. ``kind`` says which of the three that is -- a person
    ("Customer", "Administrator"), another system ("Payment gateway") or time
    ("Nightly run") -- and the diagram draws each differently. Defaults to
    "person": every actor was a "user type" before kinds existed (2026-09-18).
    """

    __tablename__ = "use_case_actors"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    project_id = Column(UUID(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False)
    account_id = Column(UUID(as_uuid=True), nullable=False)
    name = Column(String(255), nullable=False)
    description = Column(Text, nullable=True)
    kind = Column(String(16), nullable=False, server_default="person", default="person")
    pos = Column(String(64), nullable=False)
    created_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime, default=utc_now, nullable=False)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now, nullable=False)

    __table_args__ = (Index("ix_use_case_actors_account_project", "account_id", "project_id"),)


class UseCase(Base):
    """An action the system offers. ``actor_ids`` is a JSONB array of actor
    UUIDs (as strings) naming who can perform it: the diagram draws one line
    per entry. Deleting an actor scrubs it from every use case (see the
    route) rather than leaving dangling ids."""

    __tablename__ = "use_cases"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    project_id = Column(UUID(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False)
    account_id = Column(UUID(as_uuid=True), nullable=False)
    name = Column(String(255), nullable=False)
    description = Column(Text, nullable=True)
    actor_ids = Column(JSONB, nullable=False, default=list)
    pos = Column(String(64), nullable=False)
    created_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime, default=utc_now, nullable=False)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now, nullable=False)

    __table_args__ = (Index("ix_use_cases_account_project", "account_id", "project_id"),)


# ── Wireframes ──────────────────────────────────────────────────────────────


class Wireframe(Base):
    """One studio document: a named set of pages for an interface type,
    representing one or more personas. ``landing_page_id`` is the page the
    studio and preview open on; null means follow the shell's first nav link.
    A soft reference like ``ProjectPage.placement`` (no FK): a dangling id
    falls back to the automatic behaviour."""

    __tablename__ = "wireframes"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    project_id = Column(UUID(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False)
    account_id = Column(UUID(as_uuid=True), nullable=False)
    name = Column(String(255), nullable=False)
    # desktop | tablet (portrait) | tablet_landscape | mobile (always portrait).
    # The accepted values are also enforced by ck_wireframes_interface_type,
    # which lives in the migrations only -- widen both when adding one.
    interface_type = Column(String(32), nullable=False)
    # Width in px a desktop wireframe's pages are drawn at on every screen
    # (schemas.PageWidth). The framed devices have a size of their own and
    # ignore it, but keep it for a switch back to desktop.
    page_width = Column(Integer, nullable=False, default=1920, server_default="1920")
    status = Column(String(20), nullable=False, default="active")  # active | archived
    pos = Column(String(64), nullable=False)
    landing_page_id = Column(UUID(as_uuid=True), nullable=True)
    # Per-kind counters minting annotation numbers (N-3 / T-7); bumped under
    # the wireframe row lock so numbers are unique and never reused, even
    # after deleting the newest annotation.
    note_seq = Column(Integer, nullable=False, default=0)
    task_seq = Column(Integer, nullable=False, default=0)
    created_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime, default=utc_now, nullable=False)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now, nullable=False)

    __table_args__ = (Index("ix_wireframes_account_project", "account_id", "project_id"),)


class WireframePersona(Base):
    """Which personas a wireframe represents. Carries ``account_id`` purely so
    the RLS policy can be expressed on it."""

    __tablename__ = "wireframe_personas"

    wireframe_id = Column(UUID(as_uuid=True), ForeignKey("wireframes.id", ondelete="CASCADE"), primary_key=True)
    persona_id = Column(UUID(as_uuid=True), ForeignKey("personas.id", ondelete="CASCADE"), primary_key=True)
    account_id = Column(UUID(as_uuid=True), nullable=False)

    __table_args__ = (Index("ix_wireframe_personas_account_persona", "account_id", "persona_id"),)


class WireframeActor(Base):
    """Which user types (use case diagram actors) a wireframe is designed for.
    Sits alongside ``WireframePersona``: a wireframe can be for one or more
    user types *and* one or more personas. Deleting an actor cascades the link."""

    __tablename__ = "wireframe_actors"

    wireframe_id = Column(UUID(as_uuid=True), ForeignKey("wireframes.id", ondelete="CASCADE"), primary_key=True)
    actor_id = Column(UUID(as_uuid=True), ForeignKey("use_case_actors.id", ondelete="CASCADE"), primary_key=True)
    account_id = Column(UUID(as_uuid=True), nullable=False)

    __table_args__ = (Index("ix_wireframe_actors_account_actor", "account_id", "actor_id"),)


class ProjectPage(Base):
    """One wireframe page: the hot row. ``document`` holds its layout tree and
    components; ``entity_versions`` maps entity id -> page version at that
    entity's last change, for per-entity conflict detection. ``placement``
    (nullable JSONB ``{"page_id", "region_id"}``) makes this a child page that
    renders inside a region of its parent. ``presentation`` ("modal" |
    "drawer", null = ordinary page) makes every link to the page open it as an
    overlay instead of navigating."""

    __tablename__ = "project_pages"

    id = Column(UUID(as_uuid=True), primary_key=True)  # client-generated
    project_id = Column(UUID(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False)
    wireframe_id = Column(UUID(as_uuid=True), ForeignKey("wireframes.id", ondelete="CASCADE"), nullable=False)
    account_id = Column(UUID(as_uuid=True), nullable=False)
    name = Column(String(255), nullable=False)
    route = Column(String(255), nullable=True)
    pos = Column(String(64), nullable=False)  # fractional index; ordering among the wireframe's pages
    # Human-facing page number (P12), unique in the project; minted from
    # Project.page_seq by mint_page_numbers (common.py).
    number = Column(Integer, nullable=False)
    placement = Column(JSONB, nullable=True)
    presentation = Column(String(20), nullable=True)
    document = Column(JSONB, nullable=False, default=dict)
    entity_versions = Column(JSONB, nullable=False, default=dict)
    version = Column(Integer, nullable=False, default=0)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now, nullable=False)

    __table_args__ = (
        Index("ix_project_pages_account_wireframe", "account_id", "wireframe_id"),
        UniqueConstraint("project_id", "number", name="uq_project_pages_project_number"),
    )


class WireframeAnnotation(Base):
    """A developer note or task pinned to one node (region, component or
    element) of a wireframe page. ``page_id`` is a soft reference (no FK):
    snapshot restore deletes and re-inserts page rows with the same ids, and
    a CASCADE would silently destroy every annotation on each restore. ``seq``
    is the human-facing number (N-3 / T-7), minted per wireframe per kind from
    the counters on the wireframe row. ``resolved_at``/``resolved_by`` are the
    task lifecycle; null means open (and always null for notes)."""

    __tablename__ = "wireframe_annotations"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    project_id = Column(UUID(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False)
    wireframe_id = Column(UUID(as_uuid=True), ForeignKey("wireframes.id", ondelete="CASCADE"), nullable=False)
    account_id = Column(UUID(as_uuid=True), nullable=False)
    page_id = Column(UUID(as_uuid=True), nullable=False)
    kind = Column(String(10), nullable=False)  # note | task
    seq = Column(Integer, nullable=False)
    target_kind = Column(String(10), nullable=False)  # region | cmp | element
    target_id = Column(String(64), nullable=False)  # bare document uid, never "el:"-prefixed
    target_cmp_id = Column(String(64), nullable=True)  # owning component; element targets only
    target_label = Column(String(255), nullable=False, default="")  # display snapshot from creation
    text = Column(Text, nullable=False)
    resolved_at = Column(DateTime, nullable=True)
    resolved_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    updated_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime, default=utc_now, nullable=False)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now, nullable=False)

    __table_args__ = (
        UniqueConstraint("wireframe_id", "kind", "seq", name="uq_wireframe_annotations_seq"),
        Index("ix_wireframe_annotations_account_wireframe", "account_id", "wireframe_id"),
    )


class WireframeAuditLog(Base):
    """One audit entry: who did what to a wireframe, when. Append-only -- the
    single permitted mutation is the coalescing bump on a ``page_edited`` row
    (``updated_at`` plus ``detail.batches``), which is why ``updated_at`` has
    no ``onupdate`` hook. ``user_name``/``user_email`` snapshot the actor at
    write time so the trail survives user deletion; ``page_id`` is a soft
    reference so it survives page deletion and snapshot restore."""

    __tablename__ = "wireframe_audit_log"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    project_id = Column(UUID(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False)
    # Null for project-level events (a version created, locked or unlocked),
    # which belong to the project rather than to any one wireframe.
    wireframe_id = Column(UUID(as_uuid=True), ForeignKey("wireframes.id", ondelete="CASCADE"), nullable=True)
    account_id = Column(UUID(as_uuid=True), nullable=False)
    user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    user_name = Column(String(255), nullable=True)
    user_email = Column(String(255), nullable=True)
    event = Column(String(40), nullable=False)
    page_id = Column(UUID(as_uuid=True), nullable=True)
    detail = Column(JSONB, nullable=False, default=dict)
    created_at = Column(DateTime, default=utc_now, nullable=False)  # session start; the paging cursor
    updated_at = Column(DateTime, default=utc_now, nullable=False)  # bumped only by coalescing

    __table_args__ = (
        Index("ix_wireframe_audit_log_account_wireframe", "account_id", "wireframe_id", "created_at"),
    )


class ProjectVersion(Base):
    """Append-only snapshot of a wireframe's assembled export envelope."""

    __tablename__ = "project_versions"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    project_id = Column(UUID(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False)
    wireframe_id = Column(UUID(as_uuid=True), ForeignKey("wireframes.id", ondelete="CASCADE"), nullable=False)
    account_id = Column(UUID(as_uuid=True), nullable=False)
    snapshot = Column(JSONB, nullable=False)
    label = Column(String(255), nullable=True)
    reason = Column(String(40), nullable=False)  # manual | before_restore | before_replay | after_replay | before_conflict
    created_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime, default=utc_now, nullable=False)

    __table_args__ = (
        Index("ix_project_versions_account_wireframe", "account_id", "wireframe_id", "created_at"),
    )


class ProjectOpBatch(Base):
    """Idempotency record for one applied op batch. A retry with the same
    ``client_batch_id`` returns the stored result instead of re-applying."""

    __tablename__ = "project_op_batches"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    project_id = Column(UUID(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False)
    wireframe_id = Column(UUID(as_uuid=True), ForeignKey("wireframes.id", ondelete="CASCADE"), nullable=False)
    account_id = Column(UUID(as_uuid=True), nullable=False)
    client_batch_id = Column(String(64), nullable=False)
    request_hash = Column(String(64), nullable=False)
    status_code = Column(Integer, nullable=False)
    response = Column(JSONB, nullable=False)
    applied_at = Column(DateTime, default=utc_now, nullable=False)

    __table_args__ = (
        UniqueConstraint("project_id", "client_batch_id", name="uq_project_op_batches_client"),
        Index("ix_project_op_batches_account_applied", "account_id", "applied_at"),
    )


# ── Diagrams ────────────────────────────────────────────────────────────────


class ProjectDiagram(Base):
    """A free-form UML diagram. ``xml`` is the maxGraph document the editor
    round-trips; ``model`` is the derived nodes/edges JSON the LLM export
    reads. Saved whole, guarded by ``version``."""

    __tablename__ = "project_diagrams"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    project_id = Column(UUID(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False)
    account_id = Column(UUID(as_uuid=True), nullable=False)
    name = Column(String(255), nullable=False)
    kind = Column(String(24), nullable=False)
    xml = Column(Text, nullable=False, default="")
    model = Column(JSONB, nullable=False, default=dict)
    version = Column(Integer, nullable=False, default=0)
    created_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime, default=utc_now, nullable=False)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now, nullable=False)

    __table_args__ = (Index("ix_project_diagrams_account_project", "account_id", "project_id"),)


# ── Project Agent chatbot ───────────────────────────────────────────────────


class ProjectAgentMessage(Base):
    """One turn in a project's Project Agent conversation.

    Every project has exactly one ongoing conversation -- there is no
    separate session row, since nothing so far calls for more than one
    thread per project. History persists indefinitely; nothing prunes it.
    """

    __tablename__ = "project_agent_messages"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    project_id = Column(UUID(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False)
    account_id = Column(UUID(as_uuid=True), nullable=False)
    role = Column(String(16), nullable=False)  # user | assistant
    content = Column(Text, nullable=False)
    created_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime, default=utc_now, nullable=False)

    __table_args__ = (
        Index("ix_project_agent_messages_account_project", "account_id", "project_id", "created_at"),
    )


# ── Documents ───────────────────────────────────────────────────────────────


class ProjectDocument(Base):
    """Metadata for a file held in S3. ``pending`` until the browser's direct
    upload is confirmed against the object.

    Or a link to a Google Drive file (``link_url`` set): no object, no
    ``s3_key``, ``size_bytes`` 0, and ``uploaded`` from the moment it is saved.
    ``content_type`` is then the Google Workspace MIME type the address names."""

    __tablename__ = "project_documents"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    project_id = Column(UUID(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False)
    account_id = Column(UUID(as_uuid=True), nullable=False)
    filename = Column(String(255), nullable=False)
    content_type = Column(String(127), nullable=False)
    size_bytes = Column(BigInteger, nullable=False)
    s3_key = Column(String(512), nullable=True, unique=True)
    link_url = Column(String(2048), nullable=True)
    status = Column(String(12), nullable=False, default="pending")  # pending | uploaded
    # Which list the file belongs to: the project's Documents, or the example
    # data captured beside the use case model. One table, one upload path.
    purpose = Column(String(20), nullable=False, server_default="document", default="document")
    uploaded_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime, default=utc_now, nullable=False)
    confirmed_at = Column(DateTime, nullable=True)

    __table_args__ = (
        Index("ix_project_documents_account_project", "account_id", "project_id", "created_at"),
        Index("ix_project_documents_purpose", "account_id", "project_id", "purpose", "created_at"),
    )


# ── High-fidelity designs ───────────────────────────────────────────────────


class ProjectDesign(Base):
    """A brief for a high-fidelity prototype, and where its result lives.

    Studio authors only the brief: which wireframes, a name, the aesthetics
    text and the reference images. The prototype itself lives in the tool
    chosen when the design was created (``provider``), which is the single
    source of truth:

    * ``figma``: a Figma Make file (``figma_url``). Studio frames the site
      published from it (``published_url``, on figma.site), so what is on show
      is always what Make last published.
    * ``claude``: a Claude Design artifact (``figma_url`` holds its address).
      claude.ai refuses to be framed by other sites, so Studio shows its public
      share link (``published_url``) to open instead.

    See docs/high-fidelity-design.md.

    Which wireframes: ``all_wireframes`` means every active wireframe of the
    project, resolved whenever the brief is read; otherwise
    ``wireframe_ids``, in the order picked. The ids are soft references like
    ``Wireframe.landing_page_id`` (no FK): deleting a wireframe must not take
    the design with it.
    """

    __tablename__ = "project_designs"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    project_id = Column(UUID(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False)
    account_id = Column(UUID(as_uuid=True), nullable=False)
    all_wireframes = Column(Boolean, nullable=False, default=False)
    # Wireframe ids as strings; empty when all_wireframes.
    wireframe_ids = Column(JSONB, nullable=False, default=list)
    name = Column(String(255), nullable=False)
    brief = Column(Text, nullable=False, default="")
    # ids of project_documents rows with purpose "design_reference".
    reference_document_ids = Column(JSONB, nullable=False, default=list)
    # figma | claude; fixed when the design is created (e1b6c4d8f273).
    provider = Column(String(20), nullable=False, default="figma", server_default="figma")
    # Where the design is edited: the Make file, or the Claude Design artifact.
    figma_url = Column(String(2048), nullable=True)
    # What Studio shows: the site published from the Make file (framed), or
    # the artifact's public share link (linked to).
    published_url = Column(String(2048), nullable=True)
    status = Column(String(20), nullable=False, default="active")  # active | archived
    pos = Column(String(64), nullable=False)
    created_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime, default=utc_now, nullable=False)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now, nullable=False)

    __table_args__ = (Index("ix_project_designs_account_project", "account_id", "project_id"),)

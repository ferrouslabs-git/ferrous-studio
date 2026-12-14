"""Studio: page numbers

``project_pages.number`` -- a human-facing number (P12), unique in the
project, so a page can be found and searched by it -- minted from the new
``projects.page_seq`` counter under the project row lock (never reused).

Existing pages are numbered per project in wireframe order, then page order;
each project's counter starts after its highest.

Row-level security is forced on both tables, and since f7a3d8e1c265 the
WITH CHECK admits only the row's own organisation, so FORCE is lifted for
the backfill and put back before the migration ends (see b5d1f7e3a926).

Revision ID: c8f2d6a4e319
Revises: a7e3c9d2f416
Create Date: 2026-12-14
"""
from alembic import op
import sqlalchemy as sa

revision = "c8f2d6a4e319"
down_revision = "a7e3c9d2f416"
branch_labels = None
depends_on = None

_TABLES = ("projects", "project_pages", "wireframes")


def upgrade() -> None:
    op.add_column("projects", sa.Column("page_seq", sa.Integer(), nullable=False, server_default=sa.text("0")))
    op.add_column("project_pages", sa.Column("number", sa.Integer(), nullable=True))

    for table in _TABLES:
        op.execute(f"ALTER TABLE {table} NO FORCE ROW LEVEL SECURITY")
    op.execute("SELECT set_config('app.is_super_admin', 'true', true)")
    op.execute(
        """
        UPDATE project_pages p SET number = n.rn
        FROM (
            SELECT pp.id, row_number() OVER (
                PARTITION BY pp.project_id ORDER BY w.pos, pp.pos, pp.id
            ) AS rn
            FROM project_pages pp JOIN wireframes w ON w.id = pp.wireframe_id
        ) n
        WHERE p.id = n.id
        """
    )
    op.execute(
        """
        UPDATE projects pr SET page_seq = m.top
        FROM (SELECT project_id, max(number) AS top FROM project_pages GROUP BY project_id) m
        WHERE pr.id = m.project_id
        """
    )
    for table in _TABLES:
        op.execute(f"ALTER TABLE {table} FORCE ROW LEVEL SECURITY")

    op.alter_column("project_pages", "number", nullable=False)
    op.create_unique_constraint("uq_project_pages_project_number", "project_pages", ["project_id", "number"])


def downgrade() -> None:
    op.drop_constraint("uq_project_pages_project_number", "project_pages", type_="unique")
    op.drop_column("project_pages", "number")
    op.drop_column("projects", "page_seq")

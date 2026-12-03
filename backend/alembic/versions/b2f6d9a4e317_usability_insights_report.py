"""Usability insights and the public findings report

``usability_insights``: a study's findings -- observations grouped under one
statement, a recommended fix, supporting quotes and one video clip (an object
in the documents bucket). Organisation-scoped with the usual forced
row-level-security policy.

``usability_studies.report_token`` / ``report`` / ``report_published_at``: the
public report's link and the snapshot it shows.

Additive: a new table and three nullable columns.

Revision ID: b2f6d9a4e317
Revises: e8b4c2f7a913
Create Date: 2026-12-03
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision = "b2f6d9a4e317"
down_revision = "e8b4c2f7a913"
branch_labels = None
depends_on = None

RLS_POLICY = """
CREATE POLICY usability_insights_scope ON usability_insights
    USING (
        current_setting('app.is_super_admin', true) = 'true'
        OR account_id::text = current_setting('app.current_scope_id', true)
    )
    WITH CHECK (
        account_id::text = current_setting('app.current_scope_id', true)
    )
"""


def upgrade() -> None:
    op.create_table(
        "usability_insights",
        sa.Column("id", sa.UUID(), nullable=False),
        sa.Column("account_id", sa.UUID(), nullable=False),
        sa.Column("study_id", sa.UUID(), nullable=False),
        sa.Column("title", sa.Text(), nullable=False),
        sa.Column("severity", sa.String(length=16), nullable=True),
        sa.Column("recommendation", sa.Text(), nullable=True),
        sa.Column("observation_ids", postgresql.JSONB(), nullable=False, server_default="[]"),
        sa.Column("quotes", postgresql.JSONB(), nullable=False, server_default="[]"),
        sa.Column("clip_key", sa.String(length=1024), nullable=True),
        sa.Column("clip_name", sa.String(length=255), nullable=True),
        sa.Column("clip_type", sa.String(length=64), nullable=True),
        sa.Column("clip_size", sa.Integer(), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.CheckConstraint(
            "severity IS NULL OR severity IN ('high', 'medium', 'low')", name="ck_usability_insights_severity"
        ),
        sa.ForeignKeyConstraint(["study_id"], ["usability_studies.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index("ix_usability_insights_account_study", "usability_insights", ["account_id", "study_id"])
    op.execute("ALTER TABLE usability_insights ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE usability_insights FORCE ROW LEVEL SECURITY")
    op.execute(RLS_POLICY)

    op.add_column("usability_studies", sa.Column("report_token", sa.String(length=64), nullable=True))
    op.add_column("usability_studies", sa.Column("report", postgresql.JSONB(), nullable=True))
    op.add_column("usability_studies", sa.Column("report_published_at", sa.DateTime(), nullable=True))
    op.create_unique_constraint("uq_usability_studies_report_token", "usability_studies", ["report_token"])


def downgrade() -> None:
    op.drop_constraint("uq_usability_studies_report_token", "usability_studies", type_="unique")
    op.drop_column("usability_studies", "report_published_at")
    op.drop_column("usability_studies", "report")
    op.drop_column("usability_studies", "report_token")
    op.execute("DROP POLICY IF EXISTS usability_insights_scope ON usability_insights")
    op.drop_index("ix_usability_insights_account_study", table_name="usability_insights")
    op.drop_table("usability_insights")

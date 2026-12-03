"""Usability insights: screenshots in, observation links out

``usability_insights.screenshots``: annotated screenshots, as a list of
objects in the documents bucket. ``observation_ids`` goes: an insight is
written up on its own rather than grouping observations.

Dropping the column loses only which observations an insight grouped (the
observations themselves stay); production had no insights when this ran.

Revision ID: d4a7c2e9f150
Revises: b2f6d9a4e317
Create Date: 2026-12-03
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision = "d4a7c2e9f150"
down_revision = "b2f6d9a4e317"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "usability_insights",
        sa.Column("screenshots", postgresql.JSONB(), nullable=False, server_default="[]"),
    )
    op.drop_column("usability_insights", "observation_ids")


def downgrade() -> None:
    op.add_column(
        "usability_insights",
        sa.Column("observation_ids", postgresql.JSONB(), nullable=False, server_default="[]"),
    )
    op.drop_column("usability_insights", "screenshots")

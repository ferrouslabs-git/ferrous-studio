"""Documents: Google Drive links

``project_documents.link_url``: a document can be a link to a Google Drive
file instead of an uploaded object, so ``s3_key`` becomes nullable (a link has
none). Postgres lets any number of NULLs share the unique index.

Revision ID: a7e3c9d2f416
Revises: d4a7c2e9f150
Create Date: 2026-12-09
"""
from alembic import op
import sqlalchemy as sa

revision = "a7e3c9d2f416"
down_revision = "d4a7c2e9f150"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("project_documents", sa.Column("link_url", sa.String(2048), nullable=True))
    op.alter_column("project_documents", "s3_key", existing_type=sa.String(512), nullable=True)


def downgrade() -> None:
    # Links have no object to fall back to; they cannot survive the old shape.
    op.execute("DELETE FROM project_documents WHERE link_url IS NOT NULL")
    op.alter_column("project_documents", "s3_key", existing_type=sa.String(512), nullable=False)
    op.drop_column("project_documents", "link_url")

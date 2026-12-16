"""Studio: desktop page width

``wireframes.page_width`` -- the px width a desktop wireframe's pages are
drawn at on every screen, so canvas elements (stored as px offsets) line up
the same for everyone who opens it.

Existing wireframes were drawn at whatever width their author's window had;
they take 1920, the same default as new ones.

Revision ID: e3b7d5f9a218
Revises: c8f2d6a4e319
Create Date: 2026-12-15
"""
from alembic import op
import sqlalchemy as sa

revision = "e3b7d5f9a218"
down_revision = "c8f2d6a4e319"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # The column default fills existing rows without an UPDATE, so row-level
    # security needs no lifting.
    op.add_column("wireframes", sa.Column("page_width", sa.Integer(), nullable=False, server_default="1920"))


def downgrade() -> None:
    op.drop_column("wireframes", "page_width")

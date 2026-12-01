"""Release shipped_at follows its status

Until now ``board_releases.shipped_at`` was stamped the first time a release
reached DeployedToLive and never cleared, so a release moved back off Live
still read as shipped on the roadmap. The route now sets it on landing on
Live and clears it on leaving; this brings existing rows into line:

- not on Live -> shipped_at cleared;
- on Live with no shipped_at (created there, which never stamped) ->
  shipped_at = updated_at, the best record of when it got there.

Data only. Downgrade is a no-op: the cleared dates are not recoverable and
the old rule never needed them back.

board_releases has FORCE ROW LEVEL SECURITY, which would hide every row from
the migration's owner role; FORCE is lifted for this transaction only, as in
a1f6c3e8b472.

Revision ID: e8b4c2f7a913
Revises: d7a1c5e3f249
Create Date: 2026-12-01
"""
from typing import Sequence, Union

from alembic import op

revision: str = 'e8b4c2f7a913'
down_revision: Union[str, None] = 'd7a1c5e3f249'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.execute("ALTER TABLE board_releases NO FORCE ROW LEVEL SECURITY")
    op.execute("UPDATE board_releases SET shipped_at = NULL WHERE status <> 'DeployedToLive' AND shipped_at IS NOT NULL")
    op.execute(
        "UPDATE board_releases SET shipped_at = COALESCE(updated_at, created_at, now()) "
        "WHERE status = 'DeployedToLive' AND shipped_at IS NULL"
    )
    op.execute("ALTER TABLE board_releases FORCE ROW LEVEL SECURITY")


def downgrade() -> None:
    pass

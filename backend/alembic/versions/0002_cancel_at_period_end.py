"""Add subscriptions.cancel_at_period_end for end-of-period cancellation.

Revision ID: 0002_cancel_at_period_end
Revises: 0001_initial
Create Date: 2026-12-06 00:00:01

"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "0002_cancel_at_period_end"
down_revision: Union[str, None] = "0001_initial"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # Idempotent: databases adopted from a newer `create_all` may already have the column.
    columns = {c["name"] for c in sa.inspect(op.get_bind()).get_columns("subscriptions")}
    if "cancel_at_period_end" in columns:
        return
    with op.batch_alter_table("subscriptions") as batch:
        batch.add_column(
            sa.Column("cancel_at_period_end", sa.Boolean(), nullable=False, server_default=sa.false())
        )


def downgrade() -> None:
    with op.batch_alter_table("subscriptions") as batch:
        batch.drop_column("cancel_at_period_end")

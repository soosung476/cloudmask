"""Add zones.calibration_enabled / calibration_profile / calibration_backup for Room Calibration AI.

Revision ID: 0003_zone_calibration
Revises: 0002_cancel_at_period_end
Create Date: 2026-12-08 00:00:00

"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "0003_zone_calibration"
down_revision: Union[str, None] = "0002_cancel_at_period_end"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_COLUMNS = ("calibration_enabled", "calibration_profile", "calibration_backup")


def _zone_columns() -> set[str]:
    return {c["name"] for c in sa.inspect(op.get_bind()).get_columns("zones")}


def upgrade() -> None:
    # Idempotent: databases adopted from a newer `create_all` may already have the columns.
    existing = _zone_columns()
    missing = [name for name in _COLUMNS if name not in existing]
    if not missing:
        return
    with op.batch_alter_table("zones") as batch:
        if "calibration_enabled" in missing:
            batch.add_column(
                sa.Column("calibration_enabled", sa.Boolean(), nullable=False, server_default=sa.false())
            )
        if "calibration_profile" in missing:
            batch.add_column(sa.Column("calibration_profile", sa.JSON(), nullable=True))
        if "calibration_backup" in missing:
            batch.add_column(sa.Column("calibration_backup", sa.JSON(), nullable=True))


def downgrade() -> None:
    existing = _zone_columns()
    present = [name for name in _COLUMNS if name in existing]
    if not present:
        return
    with op.batch_alter_table("zones") as batch:
        for name in reversed(present):
            batch.drop_column(name)

"""Initial schema: users, clinics, subscriptions, payment logs, zones, kiosk devices, schedules.

Revision ID: 0001_initial
Revises:
Create Date: 2026-12-06 00:00:00

"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "0001_initial"
down_revision: Union[str, None] = None
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "users",
        sa.Column("id", sa.String(length=36), primary_key=True),
        sa.Column("email", sa.String(length=255), nullable=False),
        sa.Column("password_hash", sa.String(length=255), nullable=False),
        sa.Column("name", sa.String(length=120), nullable=False),
        sa.Column("locale", sa.String(length=16), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_users_email", "users", ["email"], unique=True)

    op.create_table(
        "clinics",
        sa.Column("id", sa.String(length=36), primary_key=True),
        sa.Column("owner_id", sa.String(length=36), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("name", sa.String(length=160), nullable=False),
        sa.Column("category", sa.String(length=64), nullable=False),
        sa.Column("logo_url", sa.String(length=512), nullable=True),
        sa.Column("custom_notice", sa.String(length=240), nullable=True),
        sa.Column("default_theme", sa.String(length=16), nullable=False),
        sa.Column("timezone", sa.String(length=64), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_clinics_owner_id", "clinics", ["owner_id"])

    op.create_table(
        "subscriptions",
        sa.Column("id", sa.String(length=36), primary_key=True),
        sa.Column(
            "clinic_id",
            sa.String(length=36),
            sa.ForeignKey("clinics.id", ondelete="CASCADE"),
            nullable=False,
            unique=True,
        ),
        sa.Column("plan_tier", sa.String(length=24), nullable=False),
        sa.Column("billing_cycle", sa.String(length=24), nullable=False),
        sa.Column("status", sa.String(length=24), nullable=False),
        sa.Column("max_zones", sa.Integer(), nullable=False),
        sa.Column("trial_ends_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("current_period_end", sa.DateTime(timezone=True), nullable=True),
        sa.Column("toss_customer_key", sa.String(length=128), nullable=True),
        sa.Column("toss_billing_key_enc", sa.Text(), nullable=True),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
    )

    op.create_table(
        "payment_logs",
        sa.Column("id", sa.String(length=36), primary_key=True),
        sa.Column(
            "subscription_id",
            sa.String(length=36),
            sa.ForeignKey("subscriptions.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("order_id", sa.String(length=128), nullable=False, unique=True),
        sa.Column("payment_key", sa.String(length=128), nullable=False),
        sa.Column("plan_tier", sa.String(length=24), nullable=False),
        sa.Column("billing_cycle", sa.String(length=24), nullable=False),
        sa.Column("amount_krw", sa.Integer(), nullable=False),
        sa.Column("status", sa.String(length=32), nullable=False),
        sa.Column("receipt_url", sa.String(length=512), nullable=True),
        sa.Column("paid_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_payment_logs_subscription_id", "payment_logs", ["subscription_id"])

    op.create_table(
        "zones",
        sa.Column("id", sa.String(length=36), primary_key=True),
        sa.Column("clinic_id", sa.String(length=36), sa.ForeignKey("clinics.id", ondelete="CASCADE"), nullable=False),
        sa.Column("name", sa.String(length=120), nullable=False),
        sa.Column("space_mode", sa.String(length=24), nullable=False),
        sa.Column("masking_level", sa.Integer(), nullable=False),
        sa.Column("piano_density", sa.Integer(), nullable=False),
        sa.Column("master_volume", sa.Integer(), nullable=False),
        sa.Column("theme_override", sa.String(length=16), nullable=False),
        sa.Column("fft_enabled", sa.Boolean(), nullable=False),
        sa.Column("is_playing", sa.Boolean(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_zones_clinic_id", "zones", ["clinic_id"])

    op.create_table(
        "kiosk_devices",
        sa.Column("id", sa.String(length=36), primary_key=True),
        sa.Column(
            "zone_id",
            sa.String(length=36),
            sa.ForeignKey("zones.id", ondelete="SET NULL"),
            nullable=True,
            unique=True,
        ),
        sa.Column("device_token_hash", sa.String(length=128), nullable=False),
        sa.Column("pairing_code", sa.String(length=12), nullable=True),
        sa.Column("pairing_expires_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("status", sa.String(length=24), nullable=False),
        sa.Column("user_agent", sa.String(length=255), nullable=True),
        sa.Column("last_seen_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_kiosk_devices_device_token_hash", "kiosk_devices", ["device_token_hash"], unique=True)
    op.create_index("ix_kiosk_devices_pairing_code", "kiosk_devices", ["pairing_code"], unique=True)

    op.create_table(
        "schedules",
        sa.Column("id", sa.String(length=36), primary_key=True),
        sa.Column("zone_id", sa.String(length=36), sa.ForeignKey("zones.id", ondelete="CASCADE"), nullable=False),
        sa.Column("days_of_week", sa.JSON(), nullable=False),
        sa.Column("start_time", sa.String(length=8), nullable=False),
        sa.Column("space_mode", sa.String(length=24), nullable=False),
        sa.Column("masking_level", sa.Integer(), nullable=False),
        sa.Column("piano_density", sa.Integer(), nullable=False),
        sa.Column("is_playing", sa.Boolean(), nullable=False),
        sa.Column("is_active", sa.Boolean(), nullable=False),
    )
    op.create_index("ix_schedules_zone_id", "schedules", ["zone_id"])


def downgrade() -> None:
    op.drop_index("ix_schedules_zone_id", table_name="schedules")
    op.drop_table("schedules")
    op.drop_index("ix_kiosk_devices_pairing_code", table_name="kiosk_devices")
    op.drop_index("ix_kiosk_devices_device_token_hash", table_name="kiosk_devices")
    op.drop_table("kiosk_devices")
    op.drop_index("ix_zones_clinic_id", table_name="zones")
    op.drop_table("zones")
    op.drop_index("ix_payment_logs_subscription_id", table_name="payment_logs")
    op.drop_table("payment_logs")
    op.drop_table("subscriptions")
    op.drop_index("ix_clinics_owner_id", table_name="clinics")
    op.drop_table("clinics")
    op.drop_index("ix_users_email", table_name="users")
    op.drop_table("users")

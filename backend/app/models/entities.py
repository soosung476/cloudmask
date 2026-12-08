import uuid
from datetime import datetime, timezone

from sqlalchemy import Boolean, DateTime, ForeignKey, Integer, JSON, String, Text, false
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.core.database import Base


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def new_uuid() -> str:
    return str(uuid.uuid4())


class User(Base):
    __tablename__ = "users"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    email: Mapped[str] = mapped_column(String(255), unique=True, index=True, nullable=False)
    password_hash: Mapped[str] = mapped_column(String(255), nullable=False)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    locale: Mapped[str] = mapped_column(String(16), default="ko", nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)

    clinics: Mapped[list["Clinic"]] = relationship(back_populates="owner", cascade="all, delete-orphan")


class Clinic(Base):
    __tablename__ = "clinics"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    owner_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    name: Mapped[str] = mapped_column(String(160), nullable=False)
    category: Mapped[str] = mapped_column(String(64), default="counseling", nullable=False)
    logo_url: Mapped[str | None] = mapped_column(String(512), nullable=True)
    custom_notice: Mapped[str | None] = mapped_column(String(240), nullable=True)
    default_theme: Mapped[str] = mapped_column(String(16), default="auto", nullable=False)
    timezone: Mapped[str] = mapped_column(String(64), default="Asia/Seoul", nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)

    owner: Mapped["User"] = relationship(back_populates="clinics")
    subscription: Mapped["Subscription | None"] = relationship(
        back_populates="clinic", uselist=False, cascade="all, delete-orphan"
    )
    zones: Mapped[list["Zone"]] = relationship(back_populates="clinic", cascade="all, delete-orphan")


class Subscription(Base):
    __tablename__ = "subscriptions"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    clinic_id: Mapped[str] = mapped_column(
        ForeignKey("clinics.id", ondelete="CASCADE"), unique=True, nullable=False
    )
    plan_tier: Mapped[str] = mapped_column(String(24), default="trial", nullable=False)  # trial | solo | clinic
    billing_cycle: Mapped[str] = mapped_column(String(24), default="monthly", nullable=False)  # monthly | yearly
    # trialing | active | past_due | canceled
    status: Mapped[str] = mapped_column(String(24), default="trialing", nullable=False)
    max_zones: Mapped[int] = mapped_column(Integer, default=5, nullable=False)
    trial_ends_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    current_period_end: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    cancel_at_period_end: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    toss_customer_key: Mapped[str | None] = mapped_column(String(128), nullable=True)
    toss_billing_key_enc: Mapped[str | None] = mapped_column(Text, nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow)

    clinic: Mapped["Clinic"] = relationship(back_populates="subscription")
    payment_logs: Mapped[list["PaymentLog"]] = relationship(
        back_populates="subscription", cascade="all, delete-orphan"
    )


class PaymentLog(Base):
    __tablename__ = "payment_logs"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    subscription_id: Mapped[str] = mapped_column(
        ForeignKey("subscriptions.id", ondelete="CASCADE"), nullable=False, index=True
    )
    order_id: Mapped[str] = mapped_column(String(128), unique=True, nullable=False)
    payment_key: Mapped[str] = mapped_column(String(128), nullable=False)
    plan_tier: Mapped[str] = mapped_column(String(24), nullable=False)
    billing_cycle: Mapped[str] = mapped_column(String(24), nullable=False)
    amount_krw: Mapped[int] = mapped_column(Integer, nullable=False)
    status: Mapped[str] = mapped_column(String(32), default="DONE", nullable=False)
    receipt_url: Mapped[str | None] = mapped_column(String(512), nullable=True)
    paid_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)

    subscription: Mapped["Subscription"] = relationship(back_populates="payment_logs")


class Zone(Base):
    __tablename__ = "zones"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    clinic_id: Mapped[str] = mapped_column(ForeignKey("clinics.id", ondelete="CASCADE"), nullable=False, index=True)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    space_mode: Mapped[str] = mapped_column(String(24), default="cloud", nullable=False)  # canyon | deep_sea | cloud | blue_sky
    masking_level: Mapped[int] = mapped_column(Integer, default=65, nullable=False)
    piano_density: Mapped[int] = mapped_column(Integer, default=55, nullable=False)
    master_volume: Mapped[int] = mapped_column(Integer, default=65, nullable=False)
    theme_override: Mapped[str] = mapped_column(String(16), default="auto", nullable=False)  # auto | light | dark
    fft_enabled: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    is_playing: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    # Room Calibration AI (docs/ROOM_CALIBRATION_AI_DESIGN.md §6.1)
    calibration_enabled: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    calibration_profile: Mapped[dict | None] = mapped_column(JSON(none_as_null=True), nullable=True)
    calibration_backup: Mapped[dict | None] = mapped_column(JSON(none_as_null=True), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow)

    clinic: Mapped["Clinic"] = relationship(back_populates="zones")
    kiosk_device: Mapped["KioskDevice | None"] = relationship(
        back_populates="zone", uselist=False
    )
    schedules: Mapped[list["Schedule"]] = relationship(back_populates="zone", cascade="all, delete-orphan")


class KioskDevice(Base):
    __tablename__ = "kiosk_devices"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    zone_id: Mapped[str | None] = mapped_column(
        ForeignKey("zones.id", ondelete="SET NULL"), unique=True, nullable=True
    )
    device_token_hash: Mapped[str] = mapped_column(String(128), unique=True, index=True, nullable=False)
    pairing_code: Mapped[str | None] = mapped_column(String(12), unique=True, index=True, nullable=True)
    pairing_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    status: Mapped[str] = mapped_column(String(24), default="unpaired", nullable=False)  # unpaired | paired | revoked
    user_agent: Mapped[str | None] = mapped_column(String(255), nullable=True)
    last_seen_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)

    zone: Mapped["Zone | None"] = relationship(back_populates="kiosk_device")


class Schedule(Base):
    __tablename__ = "schedules"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    zone_id: Mapped[str] = mapped_column(ForeignKey("zones.id", ondelete="CASCADE"), nullable=False, index=True)
    days_of_week: Mapped[list[int]] = mapped_column(JSON, default=lambda: [1, 2, 3, 4, 5], nullable=False)
    start_time: Mapped[str] = mapped_column(String(8), nullable=False)  # HH:MM
    space_mode: Mapped[str] = mapped_column(String(24), default="cloud", nullable=False)
    masking_level: Mapped[int] = mapped_column(Integer, default=65, nullable=False)
    piano_density: Mapped[int] = mapped_column(Integer, default=55, nullable=False)
    is_playing: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)

    zone: Mapped["Zone"] = relationship(back_populates="schedules")

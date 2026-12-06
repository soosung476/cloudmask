import re
from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, EmailStr, Field, field_validator

from app.core.security import BCRYPT_MAX_BYTES

SpaceMode = Literal["canyon", "deep_sea", "cloud", "blue_sky"]
ThemeOverride = Literal["auto", "light", "dark"]
PlanTier = Literal["trial", "solo", "clinic"]
EffectiveTierLiteral = Literal["trial", "solo", "clinic", "expired"]
BillingCycle = Literal["monthly", "yearly"]
KioskAudioState = Literal["running", "locked", "suspended", "unknown"]

_START_TIME_RE = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")
DayOfWeek = Annotated[int, Field(strict=True, ge=0, le=7)]


def _check_password_bytes(value: str) -> str:
    if len(value.encode("utf-8")) > BCRYPT_MAX_BYTES:
        raise ValueError(f"비밀번호는 UTF-8 기준 {BCRYPT_MAX_BYTES}바이트 이하여야 합니다.")
    return value


class SignupRequest(BaseModel):
    email: EmailStr
    password: str = Field(min_length=6, max_length=128)
    name: str = Field(min_length=1, max_length=120)
    clinic_name: str = Field(min_length=1, max_length=160)
    category: str = Field(default="counseling", max_length=64)
    locale: str = Field(default="ko", max_length=16)

    _password_bytes = field_validator("password")(_check_password_bytes)

    @field_validator("name", "clinic_name")
    @classmethod
    def _not_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("공백만 입력할 수 없습니다.")
        return value


class LoginRequest(BaseModel):
    email: EmailStr
    password: str = Field(min_length=1, max_length=128)

    _password_bytes = field_validator("password")(_check_password_bytes)


class AuthResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    user_id: str
    email: str
    name: str
    clinic_id: str
    clinic_name: str
    plan_tier: str


class ClinicOut(BaseModel):
    id: str
    name: str
    category: str
    logo_url: str | None = None
    custom_notice: str | None = None
    default_theme: str
    timezone: str


class ClinicUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=160)
    category: str | None = Field(default=None, max_length=64)
    custom_notice: str | None = Field(default=None, max_length=240)
    default_theme: ThemeOverride | None = None


class ScheduleOut(BaseModel):
    id: str
    zone_id: str
    days_of_week: list[int]
    start_time: str
    space_mode: SpaceMode
    masking_level: int
    piano_density: int
    is_playing: bool
    is_active: bool


def _validate_days(value: list[int]) -> list[int]:
    if not value:
        raise ValueError("요일을 하나 이상 선택해 주세요.")
    if len(set(value)) != len(value) or (0 in value and 7 in value):
        raise ValueError("요일이 중복되었습니다.")
    return sorted(value)


def _validate_start_time(value: str) -> str:
    if not _START_TIME_RE.match(value):
        raise ValueError("시작 시간은 00:00 ~ 23:59 (HH:MM) 형식이어야 합니다.")
    return value


class ScheduleCreate(BaseModel):
    days_of_week: list[DayOfWeek] = Field(default_factory=lambda: [1, 2, 3, 4, 5])
    start_time: str
    space_mode: SpaceMode = "cloud"
    masking_level: int = Field(default=65, ge=0, le=100)
    piano_density: int = Field(default=55, ge=0, le=100)
    is_playing: bool = True
    is_active: bool = True

    _days = field_validator("days_of_week")(_validate_days)
    _start = field_validator("start_time")(_validate_start_time)


class ScheduleUpdate(BaseModel):
    days_of_week: list[DayOfWeek] | None = None
    start_time: str | None = None
    space_mode: SpaceMode | None = None
    masking_level: int | None = Field(default=None, ge=0, le=100)
    piano_density: int | None = Field(default=None, ge=0, le=100)
    is_playing: bool | None = None
    is_active: bool | None = None

    @field_validator("days_of_week")
    @classmethod
    def _days(cls, value: list[int] | None) -> list[int] | None:
        return None if value is None else _validate_days(value)

    @field_validator("start_time")
    @classmethod
    def _start(cls, value: str | None) -> str | None:
        return None if value is None else _validate_start_time(value)


class ZoneOut(BaseModel):
    id: str
    clinic_id: str
    name: str
    space_mode: SpaceMode
    masking_level: int
    piano_density: int
    master_volume: int
    theme_override: ThemeOverride
    fft_enabled: bool
    is_playing: bool
    paired: bool = False
    device_online: bool = False
    kiosk_audio_state: str = "unknown"  # running | locked | suspended | unknown
    kiosk_fft_active: bool = False
    schedules: list[ScheduleOut] = Field(default_factory=list)
    # Last time the zone state changed (manual edit or server-applied schedule). Clients use it
    # to avoid re-applying a schedule firing that happened before a later manual override.
    updated_at: datetime | None = None


class ZoneCreate(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    space_mode: SpaceMode = "cloud"


class ZoneUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    space_mode: SpaceMode | None = None
    masking_level: int | None = Field(default=None, ge=0, le=100)
    piano_density: int | None = Field(default=None, ge=0, le=100)
    master_volume: int | None = Field(default=None, ge=0, le=100)
    theme_override: ThemeOverride | None = None
    fft_enabled: bool | None = None
    is_playing: bool | None = None

    def changes(self) -> dict:
        """Explicitly-set, non-null fields (null would violate NOT NULL columns)."""
        return {k: v for k, v in self.model_dump(exclude_unset=True).items() if v is not None}


class BulkPlaybackRequest(BaseModel):
    is_playing: bool


class KioskRegisterRequest(BaseModel):
    user_agent: str | None = Field(default=None, max_length=255)


class KioskRegisterResponse(BaseModel):
    device_id: str
    device_token: str
    pairing_code: str
    pairing_expires_at: datetime


class KioskPairRequest(BaseModel):
    pairing_code: str = Field(min_length=6, max_length=16)
    zone_id: str = Field(min_length=1, max_length=64)

    @field_validator("pairing_code")
    @classmethod
    def _six_digits(cls, value: str) -> str:
        value = value.strip().replace(" ", "").replace("-", "")
        if not re.fullmatch(r"\d{6}", value):
            raise ValueError("페어링 코드는 6자리 숫자입니다.")
        return value


class KioskBootstrapResponse(BaseModel):
    paired: bool
    device_id: str
    pairing_code: str | None = None
    pairing_expires_at: datetime | None = None
    zone: ZoneOut | None = None
    clinic: ClinicOut | None = None
    schedules: list[ScheduleOut] = Field(default_factory=list)


class SubscriptionOut(BaseModel):
    plan_tier: str
    effective_tier: EffectiveTierLiteral
    billing_cycle: str
    status: str
    max_zones: int
    trial_ends_at: datetime | None = None
    current_period_end: datetime | None = None
    cancel_at_period_end: bool = False
    has_billing_key: bool = False
    features: dict[str, bool]


class TossIssueKeyRequest(BaseModel):
    auth_key: str = Field(min_length=4, max_length=256)
    # Accepted for backwards compatibility but ignored: the server owns the customer key.
    customer_key: str | None = Field(default=None, max_length=128)
    plan_tier: Literal["solo", "clinic"]
    billing_cycle: BillingCycle = "monthly"


class PlanChangeRequest(BaseModel):
    plan_tier: Literal["solo", "clinic"]
    billing_cycle: BillingCycle = "monthly"


class PaymentLogOut(BaseModel):
    id: str
    order_id: str
    plan_tier: str
    billing_cycle: str
    amount_krw: int
    status: str
    receipt_url: str | None = None
    paid_at: datetime

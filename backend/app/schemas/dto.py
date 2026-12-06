from datetime import datetime
from typing import Literal

from pydantic import BaseModel, EmailStr, Field

SpaceMode = Literal["canyon", "deep_sea", "cloud", "blue_sky"]
ThemeOverride = Literal["auto", "light", "dark"]
PlanTier = Literal["trial", "solo", "clinic"]
BillingCycle = Literal["monthly", "yearly"]


class SignupRequest(BaseModel):
    email: EmailStr
    password: str = Field(min_length=6, max_length=128)
    name: str = Field(min_length=1, max_length=120)
    clinic_name: str = Field(min_length=1, max_length=160)
    category: str = Field(default="counseling", max_length=64)
    locale: str = Field(default="ko", max_length=16)


class LoginRequest(BaseModel):
    email: EmailStr
    password: str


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


class ScheduleCreate(BaseModel):
    days_of_week: list[int] = Field(default=[1, 2, 3, 4, 5])
    start_time: str = Field(pattern=r"^\d{2}:\d{2}$")
    space_mode: SpaceMode = "cloud"
    masking_level: int = Field(default=65, ge=0, le=100)
    piano_density: int = Field(default=55, ge=0, le=100)
    is_playing: bool = True
    is_active: bool = True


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
    schedules: list[ScheduleOut] = Field(default_factory=list)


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


class KioskRegisterRequest(BaseModel):
    user_agent: str | None = Field(default=None, max_length=255)


class KioskRegisterResponse(BaseModel):
    device_id: str
    device_token: str
    pairing_code: str
    pairing_expires_at: datetime


class KioskPairRequest(BaseModel):
    pairing_code: str = Field(min_length=6, max_length=6)
    zone_id: str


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
    billing_cycle: str
    status: str
    max_zones: int
    trial_ends_at: datetime | None = None
    current_period_end: datetime | None = None
    has_billing_key: bool = False
    features: dict[str, bool]


class TossIssueKeyRequest(BaseModel):
    auth_key: str = Field(min_length=4, max_length=256)
    customer_key: str = Field(min_length=4, max_length=128)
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

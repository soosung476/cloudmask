import json
import re
from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, EmailStr, Field, StrictBool, field_validator, model_validator

from app.core.security import BCRYPT_MAX_BYTES

SpaceMode = Literal["canyon", "deep_sea", "cloud", "blue_sky"]
ThemeOverride = Literal["auto", "light", "dark"]
PlanTier = Literal["trial", "solo", "clinic"]
EffectiveTierLiteral = Literal["trial", "solo", "clinic", "expired"]
BillingCycle = Literal["monthly", "yearly"]
KioskAudioState = Literal["running", "locked", "suspended", "degraded", "unknown"]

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


class WsTicketResponse(BaseModel):
    """One-time (single use, short-lived) WebSocket handshake ticket — keeps the JWT out of URLs."""

    ticket: str
    expires_in: int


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
    # Room Calibration AI: profile is plan-filtered by `serialize_zone` (see serializers).
    calibration_enabled: bool = False
    calibration_profile: dict | None = None
    has_calibration_backup: bool = False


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


# ── Room Calibration AI (docs/ROOM_CALIBRATION_AI_DESIGN.md §6.2) ─────────────

CalibrationMode = Literal["single", "dual"]
CalibrationSolverId = Literal["dsp-sti-v1", "onnx-room-v2"]
SpeakerClass = Literal["small_portable", "standard_bt", "full_range"]
LeakageType = Literal["minimal", "low_mid_wall", "high_mid_gap", "broadband"]
PrivacyGrade = Literal["A+", "A", "B", "C"]
CalibrationTipCode = Literal[
    "high_mid_door_placement",
    "low_mid_wall_placement",
    "broadband_leakage_partition",
    "minimal_leakage_light_masking",
    "small_speaker_wall_placement",
    "speaker_distortion_volume_capped",
    "high_reverb_piano_tamed",
    "bluetooth_delay_detected",
    "ambient_noise_unsteady",
    "near_field_placement",
]

ROOM_EQ_FREQS: tuple[int, ...] = (200, 360, 650, 1150, 2000, 3200)
SPEAKER_SAFE_MAX: dict[str, int] = {"small_portable": 80, "standard_bt": 90, "full_range": 95}
CALIBRATION_MAX_BYTES = 8192
CALIBRATION_MAX_TIPS = 3

# Per-band boost caps (dB). Harsh presence bands are always capped; small portable speakers
# additionally can't reproduce low-mid boosts without distortion.
_EQ_GAIN_CAPS: dict[int, float] = {2000: 2.0, 3200: 1.5}
_EQ_GAIN_CAPS_SMALL_PORTABLE: dict[int, float] = {200: 0.0, 360: 1.5}


def _finite(ge: float, le: float):
    # strict: rejects numeric strings/bools (ints are still accepted for floats).
    return Annotated[float, Field(strict=True, ge=ge, le=le, allow_inf_nan=False)]


def _strict_int(ge: int, le: int):
    return Annotated[int, Field(strict=True, ge=ge, le=le)]


FiniteUnitFloat = _finite(0, 1)


def sti_to_privacy_grade(sti: float) -> PrivacyGrade:
    if sti <= 0.18:
        return "A+"
    if sti <= 0.28:
        return "A"
    if sti <= 0.42:
        return "B"
    return "C"


class _StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class RoomEqBandDto(_StrictModel):
    freq: _finite(100, 5000)
    q: _finite(0.5, 4.0)
    gain_db: _finite(-6.0, 3.5)


class RoomMaskerOffsetsDto(_StrictModel):
    ceiling_hz_delta: _finite(-350, 450)
    tilt_db_delta: _finite(-1.5, 1.5)
    body_peak_db_delta: _finite(-1.5, 2.0)
    texture_rel_db_delta: _finite(-2.0, 2.0)


class PianoReverbScaleDto(_StrictModel):
    wet_scale: _finite(0.45, 1.0)
    rt60_scale: _finite(0.55, 1.0)


class PreferenceAxesDto(_StrictModel):
    masking: _finite(-1.0, 1.0)
    warmth: _finite(-1.0, 1.0)
    piano: _finite(-1.0, 1.0)


class CalibrationRecommendedDto(_StrictModel):
    space_mode: SpaceMode
    masking_level: _strict_int(0, 100)
    piano_density: _strict_int(0, 100)
    master_volume: _strict_int(0, 100)


class CalibrationDiagnosticsDto(_StrictModel):
    room_rt60_sec: _finite(0, 10)
    delay_ms: _finite(0, 1000)
    is_bluetooth: StrictBool
    thd_percent: _finite(0, 100)
    safe_max_volume: _strict_int(0, 100)
    speaker_class: SpeakerClass
    # Mode B (dual) leakage/STI report. Optional so plan-filtered Solo profiles (where these are
    # stripped to null) round-trip through PREVIEW/PUT; `dual` profiles must carry all of them.
    leakage_type: LeakageType | None = None
    estimated_sti_before: FiniteUnitFloat | None = None
    estimated_sti_after: FiniteUnitFloat | None = None
    privacy_grade: PrivacyGrade | None = None
    # Raw input is bounded before dedupe so a huge payload can't be smuggled through.
    tips: list[CalibrationTipCode] = Field(default_factory=list, max_length=16)

    @field_validator("tips")
    @classmethod
    def _dedupe_tips(cls, value: list[str]) -> list[str]:
        deduped = list(dict.fromkeys(value))
        if len(deduped) > CALIBRATION_MAX_TIPS:
            raise ValueError(f"보정 팁은 최대 {CALIBRATION_MAX_TIPS}개까지 허용됩니다.")
        return deduped


class RoomCalibrationProfileDto(_StrictModel):
    version: Literal[1] = 1
    mode: CalibrationMode
    solver_id: CalibrationSolverId
    calibrated_at: datetime
    eq_bands: list[RoomEqBandDto] = Field(min_length=6, max_length=6)
    masker_offsets: RoomMaskerOffsetsDto
    piano_reverb: PianoReverbScaleDto
    preference_axes: PreferenceAxesDto
    recommended: CalibrationRecommendedDto
    diagnostics: CalibrationDiagnosticsDto

    @model_validator(mode="after")
    def _enforce_invariants(self) -> "RoomCalibrationProfileDto":
        # 1) EQ bands must be exactly the canonical center frequencies (any order, no dupes).
        by_freq: dict[int, RoomEqBandDto] = {}
        for band in self.eq_bands:
            freq = band.freq
            if freq not in ROOM_EQ_FREQS or int(freq) in by_freq:
                raise ValueError(f"EQ 밴드 주파수는 {list(ROOM_EQ_FREQS)} 각각 정확히 1개여야 합니다.")
            by_freq[int(freq)] = band
        ordered = [by_freq[f] for f in ROOM_EQ_FREQS]
        for f, band in zip(ROOM_EQ_FREQS, ordered):
            band.freq = float(f)

        # 2) Per-band boost caps.
        caps = dict(_EQ_GAIN_CAPS)
        if self.diagnostics.speaker_class == "small_portable":
            caps.update(_EQ_GAIN_CAPS_SMALL_PORTABLE)
        for band in ordered:
            cap = caps.get(int(band.freq))
            if cap is not None and band.gain_db > cap:
                raise ValueError(f"{int(band.freq)} Hz 밴드 게인은 {cap} dB 이하여야 합니다.")
        self.eq_bands = ordered

        # 3) Speaker-safe volume ceilings.
        diag = self.diagnostics
        speaker_max = SPEAKER_SAFE_MAX[diag.speaker_class]
        if diag.safe_max_volume > speaker_max:
            raise ValueError(f"safe_max_volume은 {diag.speaker_class} 스피커 기준 {speaker_max} 이하여야 합니다.")
        if self.recommended.master_volume > diag.safe_max_volume:
            raise ValueError("추천 마스터 볼륨은 safe_max_volume 이하여야 합니다.")

        # 4) Dual-device (Mode B) profiles always carry the full leakage/STI report.
        if self.mode == "dual" and (
            diag.leakage_type is None or diag.estimated_sti_before is None or diag.estimated_sti_after is None
        ):
            raise ValueError("듀얼 기기(Mode B) 프로필에는 leakage_type 및 STI 진단 값이 필요합니다.")

        # 5) Never trust a client-supplied grade: derive it from the post-calibration STI (or null).
        if diag.estimated_sti_after is not None:
            diag.privacy_grade = sti_to_privacy_grade(diag.estimated_sti_after)
        else:
            diag.privacy_grade = None

        # 6) Serialized size cap.
        encoded = json.dumps(self.model_dump(mode="json"), separators=(",", ":")).encode("utf-8")
        if len(encoded) > CALIBRATION_MAX_BYTES:
            raise ValueError(f"보정 프로필은 {CALIBRATION_MAX_BYTES}바이트 이하여야 합니다.")
        return self


class RoomCalibrationSaveRequest(_StrictModel):
    profile: RoomCalibrationProfileDto
    apply_recommended: StrictBool = False
    # Live WS session this save completes (if any); a mismatch aborts the other in-flight session.
    session_id: str | None = Field(default=None, max_length=128)


class CalibrationToggleRequest(_StrictModel):
    enabled: StrictBool

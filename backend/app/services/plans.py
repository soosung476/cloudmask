from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import TYPE_CHECKING, Literal

from app.core.config import settings

if TYPE_CHECKING:  # pragma: no cover
    from app.models.entities import Subscription

EffectiveTier = Literal["trial", "solo", "clinic", "expired"]
PAID_TIERS = ("solo", "clinic")


@dataclass(frozen=True)
class PlanConfig:
    tier: str
    max_zones: int
    monthly_krw: int
    yearly_monthly_krw: int
    custom_branding: bool
    schedules: bool
    local_fft: bool
    room_calibration_basic: bool
    room_calibration_dual: bool


PLAN_CONFIGS: dict[str, PlanConfig] = {
    "trial": PlanConfig(
        tier="trial",
        max_zones=5,
        monthly_krw=0,
        yearly_monthly_krw=0,
        custom_branding=True,
        schedules=True,
        local_fft=True,
        room_calibration_basic=True,
        room_calibration_dual=True,
    ),
    "solo": PlanConfig(
        tier="solo",
        max_zones=1,
        monthly_krw=29_000,
        yearly_monthly_krw=23_200,
        custom_branding=False,
        schedules=False,
        local_fft=False,
        room_calibration_basic=True,
        room_calibration_dual=False,
    ),
    "clinic": PlanConfig(
        tier="clinic",
        max_zones=5,
        monthly_krw=79_000,
        yearly_monthly_krw=63_200,
        custom_branding=True,
        schedules=True,
        local_fft=True,
        room_calibration_basic=True,
        room_calibration_dual=True,
    ),
    # Lapsed trial / unpaid subscription: existing single-zone masking keeps working,
    # but no premium features and no new zones beyond one.
    "expired": PlanConfig(
        tier="expired",
        max_zones=1,
        monthly_krw=0,
        yearly_monthly_krw=0,
        custom_branding=False,
        schedules=False,
        local_fft=False,
        room_calibration_basic=False,
        room_calibration_dual=False,
    ),
}


def get_plan_config(tier: str) -> PlanConfig:
    return PLAN_CONFIGS.get(tier, PLAN_CONFIGS["expired"])


def calculate_charge_krw(tier: str, billing_cycle: str) -> int:
    cfg = get_plan_config(tier)
    if billing_cycle == "yearly":
        return cfg.yearly_monthly_krw * 12
    return cfg.monthly_krw


def billing_period(billing_cycle: str) -> timedelta:
    return timedelta(days=365 if billing_cycle == "yearly" else 30)


def get_feature_flags(tier: str) -> dict[str, bool]:
    cfg = get_plan_config(tier)
    return {
        "custom_branding": cfg.custom_branding,
        "schedules": cfg.schedules,
        "local_fft": cfg.local_fft,
        "multi_zone": cfg.max_zones > 1,
        "room_calibration_basic": cfg.room_calibration_basic,
        "room_calibration_dual": cfg.room_calibration_dual,
    }


def as_utc(dt: datetime | None) -> datetime | None:
    """Normalize DB datetimes (SQLite returns naive values) to aware UTC."""
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def effective_tier(sub: "Subscription | None", now: datetime | None = None) -> EffectiveTier:
    """Resolve the tier a clinic is actually entitled to *right now*.

    - trialing: 'trial' until trial_ends_at, then 'expired'
    - active / canceled: stored paid tier until current_period_end, then 'expired'
      (active rows without a period end are legacy grants and keep their tier)
    - past_due: stored paid tier during a short grace window after current_period_end
    - anything else: 'expired'
    """
    if sub is None:
        return "expired"
    now = as_utc(now) or datetime.now(timezone.utc)
    status = (sub.status or "").lower()
    tier = sub.plan_tier
    trial_end = as_utc(sub.trial_ends_at)
    period_end = as_utc(sub.current_period_end)

    if status == "trialing":
        if tier in PAID_TIERS and period_end is not None:
            # Defensive: a paid period already started while status lagged behind.
            return tier if period_end >= now else "expired"  # type: ignore[return-value]
        if trial_end is not None and trial_end >= now:
            return "trial"
        return "expired"

    if tier not in PAID_TIERS:
        return "expired"

    if status == "active":
        if period_end is None or period_end >= now:
            return tier  # type: ignore[return-value]
        return "expired"

    if status == "past_due":
        grace = timedelta(days=settings.past_due_grace_days)
        if period_end is not None and now <= period_end + grace:
            return tier  # type: ignore[return-value]
        return "expired"

    if status == "canceled":
        if period_end is not None and period_end >= now:
            return tier  # type: ignore[return-value]
        return "expired"

    return "expired"

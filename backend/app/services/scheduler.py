"""Server-side evaluation of zone schedules (영업시간 자동 스케줄러).

Kiosks also evaluate schedules locally, but that only works while a kiosk tab is open and its
clock/timezone is right. The server is the source of truth: every tick it finds, per zone, the
most recent schedule firing (in the clinic's own timezone) and applies it to the zone — but only
if that firing happened *after* the zone's last change (`Zone.updated_at`). A manual change made
after a firing therefore wins until the next firing, and each firing is applied exactly once.

Weekday convention: ISO 1=Mon … 7=Sun (what the dashboard sends); 0 is also accepted as Sunday.
"""

import asyncio
import logging
from collections.abc import Iterable
from datetime import datetime, time, timedelta, timezone
from typing import Protocol
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy import select
from sqlalchemy.orm import selectinload

from app.api.serializers import broadcast_zone
from app.core.database import AsyncSessionLocal
from app.models.entities import Clinic, Schedule, Zone, utcnow
from app.services.plans import as_utc, effective_tier, get_plan_config
from app.ws.manager import ws_manager

logger = logging.getLogger("cloudmask.scheduler")

DEFAULT_TIMEZONE = "Asia/Seoul"
LOOKBACK_DAYS = 7
SCHEDULED_FIELDS = ("space_mode", "masking_level", "piano_density", "is_playing")


class ScheduleLike(Protocol):
    is_active: bool
    days_of_week: list[int]
    start_time: str


def clinic_zoneinfo(name: str | None) -> ZoneInfo:
    """The clinic's IANA timezone, falling back to Asia/Seoul for unknown/invalid names."""
    try:
        return ZoneInfo(name or DEFAULT_TIMEZONE)
    except (ZoneInfoNotFoundError, ValueError):
        logger.warning("Unknown clinic timezone %r; using %s", name, DEFAULT_TIMEZONE)
        return ZoneInfo(DEFAULT_TIMEZONE)


def _parse_start(value: str) -> time | None:
    try:
        hh, mm = (int(p) for p in value.split(":")[:2])
        return time(hh, mm)
    except (ValueError, TypeError):
        return None


def _runs_on(days: set[int], iso_weekday: int) -> bool:
    return iso_weekday in days or (iso_weekday == 7 and 0 in days)


def latest_firing(
    schedules: Iterable[ScheduleLike], now: datetime, tz: ZoneInfo
) -> tuple[ScheduleLike, datetime] | None:
    """Most recent (schedule, fired_at_utc) at or before `now`, looking back up to a week."""
    now_utc = as_utc(now) or utcnow()
    local_today = now_utc.astimezone(tz).date()
    best: tuple[ScheduleLike, datetime] | None = None

    for schedule in schedules:
        if not schedule.is_active:
            continue
        days = set(schedule.days_of_week or [])
        start = _parse_start(schedule.start_time or "")
        if not days or start is None:
            continue
        for offset in range(LOOKBACK_DAYS + 1):
            day = local_today - timedelta(days=offset)
            if not _runs_on(days, day.isoweekday()):
                continue
            fired_at = datetime.combine(day, start, tzinfo=tz).astimezone(timezone.utc)
            if fired_at > now_utc:
                continue  # later today: not fired yet
            if best is None or fired_at > best[1]:
                best = (schedule, fired_at)
            break  # earliest matching offset is this schedule's most recent firing
    return best


async def evaluate_due_schedules(now: datetime | None = None) -> list[str]:
    """Apply every schedule firing that is newer than its zone's last change.

    Returns the ids of the zones that were updated (each was broadcast as STATE_SYNC to its
    paired kiosk and the clinic's remotes).
    """
    now = as_utc(now) or utcnow()
    applied: list[tuple[Clinic, Zone, str]] = []

    async with AsyncSessionLocal() as db:
        clinics_with_schedules = (
            select(Zone.clinic_id)
            .join(Schedule, Schedule.zone_id == Zone.id)
            .where(Schedule.is_active.is_(True))
            .distinct()
        )
        res = await db.execute(
            select(Clinic)
            .options(
                selectinload(Clinic.subscription),
                selectinload(Clinic.zones).selectinload(Zone.schedules),
                selectinload(Clinic.zones).selectinload(Zone.kiosk_device),
            )
            .where(Clinic.id.in_(clinics_with_schedules))
        )
        for clinic in res.scalars().all():
            tier = effective_tier(clinic.subscription, now)
            if not get_plan_config(tier).schedules:
                continue
            tz = clinic_zoneinfo(clinic.timezone)
            for zone in clinic.zones:
                hit = latest_firing(sorted(zone.schedules, key=lambda s: (s.start_time, s.id)), now, tz)
                if hit is None:
                    continue
                schedule, fired_at = hit
                last_change = as_utc(zone.updated_at)
                if last_change is not None and fired_at <= last_change:
                    continue  # already applied, or manually overridden since this firing
                for field in SCHEDULED_FIELDS:
                    setattr(zone, field, getattr(schedule, field))
                # Explicit timestamp marks this firing as consumed even if no value changed.
                zone.updated_at = now
                applied.append((clinic, zone, tier))

        if not applied:
            return []
        await db.commit()

        for clinic, zone, tier in applied:
            try:
                await broadcast_zone(clinic, zone, tier)
            except Exception:  # pragma: no cover - a dead socket must not stop other zones
                logger.exception("Failed to broadcast scheduled state for zone %s", zone.id)

    zone_ids = [zone.id for _, zone, _ in applied]
    logger.info("Applied scheduled state to %d zone(s)", len(zone_ids))
    return zone_ids


async def run_scheduler_loop(interval_seconds: float) -> None:
    """Evaluate schedules forever (until cancelled). Errors are logged, never fatal."""
    while True:
        try:
            await ws_manager.sweep_expired_calibrations()
            await evaluate_due_schedules()
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Schedule evaluation failed")
        await asyncio.sleep(interval_seconds)

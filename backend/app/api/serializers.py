"""Entity → DTO serialization plus helpers that push state to kiosks/remotes.

Passing an effective `tier` applies plan gating to kiosk-facing payloads: features the
clinic is not entitled to (FFT, schedules, custom branding) are stripped/ignored.
"""

import copy
import hashlib
import json
from datetime import timedelta

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.models.entities import Clinic, Schedule, Zone, utcnow
from app.schemas.dto import ClinicOut, ScheduleOut, ZoneOut
from app.services.plans import as_utc, get_plan_config
from app.ws.manager import ws_manager

DEFAULT_NOTICE = "대화 프라이버시 음향 보호 중 · 음성 녹음 기능 없음"
RECENTLY_SEEN = timedelta(seconds=12)


def serialize_clinic(clinic: Clinic, tier: str | None = None) -> ClinicOut:
    logo_url = clinic.logo_url
    notice = clinic.custom_notice
    if tier is not None and not get_plan_config(tier).custom_branding:
        logo_url = None
        notice = DEFAULT_NOTICE
    return ClinicOut(
        id=clinic.id,
        name=clinic.name,
        category=clinic.category,
        logo_url=logo_url,
        custom_notice=notice,
        default_theme=clinic.default_theme,
        timezone=clinic.timezone,
    )


def serialize_schedule(schedule: Schedule) -> ScheduleOut:
    return ScheduleOut(
        id=schedule.id,
        zone_id=schedule.zone_id,
        days_of_week=list(schedule.days_of_week or []),
        start_time=schedule.start_time,
        space_mode=schedule.space_mode,
        masking_level=schedule.masking_level,
        piano_density=schedule.piano_density,
        is_playing=schedule.is_playing,
        is_active=schedule.is_active,
    )


# Clinic-only (Mode B / detailed STI report) diagnostics hidden from tiers without `dual`.
_DUAL_ONLY_DIAGNOSTICS: dict[str, object] = {
    "leakage_type": None,
    "estimated_sti_before": None,
    "estimated_sti_after": None,
    "privacy_grade": None,
}


def filter_calibration_profile(profile: dict | None, tier: str | None) -> dict | None:
    """Plan-gate a stored calibration profile without mutating it.

    Tiers lacking `room_calibration_dual` keep every DSP-relevant field (EQ, masker offsets,
    piano reverb, preference axes, recommended, basic diagnostics) so kiosk playback is
    identical; only the detailed leakage/STI report is stripped.
    """
    if profile is None:
        return None
    filtered = copy.deepcopy(profile)
    if tier is None or get_plan_config(tier).room_calibration_dual:
        return filtered
    diagnostics = filtered.get("diagnostics")
    if isinstance(diagnostics, dict):
        diagnostics.update(_DUAL_ONLY_DIAGNOSTICS)
        diagnostics["tips"] = []
    return filtered


def canonical_profile_json(profile: dict | None) -> str:
    """Deterministic JSON for profile comparison/hashing (key order & whitespace independent)."""
    return json.dumps(profile, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def calibration_profile_hash(profile: dict | None) -> str:
    return hashlib.sha256(canonical_profile_json(profile).encode("utf-8")).hexdigest()


_IMMUTABLE_DIAGNOSTIC_KEYS = (
    "room_rt60_sec",
    "delay_ms",
    "is_bluetooth",
    "thd_percent",
    "safe_max_volume",
    "speaker_class",
    "leakage_type",
    "estimated_sti_before",
)


def calibration_measurement_hash(profile: dict | None) -> str:
    """Hash of the immutable measured fields (everything PreferenceTuner is NOT allowed to alter)."""
    if not isinstance(profile, dict):
        return calibration_profile_hash(None)
    diag = profile.get("diagnostics") if isinstance(profile.get("diagnostics"), dict) else {}
    fingerprint = {
        "mode": profile.get("mode"),
        "solver_id": profile.get("solver_id"),
        "calibrated_at": profile.get("calibrated_at"),
        "diagnostics": {k: diag.get(k) for k in _IMMUTABLE_DIAGNOSTIC_KEYS},
    }
    return hashlib.sha256(canonical_profile_json(fingerprint).encode("utf-8")).hexdigest()


def visible_schedules(zone: Zone, tier: str | None = None) -> list[ScheduleOut]:
    if tier is not None and not get_plan_config(tier).schedules:
        return []
    return [serialize_schedule(s) for s in (zone.schedules or [])]


def paired_device_id(zone: Zone) -> str | None:
    device = zone.kiosk_device
    return device.id if (device and device.status == "paired") else None


def serialize_zone(zone: Zone, tier: str | None = None) -> ZoneOut:
    device = zone.kiosk_device
    paired = bool(device and device.status == "paired")
    online = False
    live = None
    if paired and device:
        live = ws_manager.kiosk_live(device.id)
        last_seen = as_utc(device.last_seen_at)
        recently_seen = bool(last_seen and (utcnow() - last_seen) <= RECENTLY_SEEN)
        online = ws_manager.is_kiosk_online(device.id) or recently_seen

    fft_enabled = zone.fft_enabled
    if tier is not None and not get_plan_config(tier).local_fft:
        fft_enabled = False

    return ZoneOut(
        id=zone.id,
        clinic_id=zone.clinic_id,
        name=zone.name,
        space_mode=zone.space_mode,
        masking_level=zone.masking_level,
        piano_density=zone.piano_density,
        master_volume=zone.master_volume,
        theme_override=zone.theme_override,
        fft_enabled=fft_enabled,
        is_playing=zone.is_playing,
        paired=paired,
        device_online=online,
        kiosk_audio_state=live.audio_state if live else "unknown",
        kiosk_fft_active=bool(live.fft_active) if live else False,
        schedules=visible_schedules(zone, tier),
        updated_at=as_utc(zone.updated_at),
        calibration_enabled=bool(zone.calibration_enabled),
        calibration_profile=filter_calibration_profile(zone.calibration_profile, tier),
        has_calibration_backup=zone.calibration_backup is not None,
    )


def zone_sync_payload(clinic: Clinic, zone: Zone, tier: str) -> dict:
    zone_out = serialize_zone(zone, tier)
    return {
        "zone": zone_out.model_dump(mode="json"),
        "clinic": serialize_clinic(clinic, tier).model_dump(mode="json"),
        "schedules": [s.model_dump(mode="json") for s in zone_out.schedules],
    }


async def broadcast_zone(clinic: Clinic, zone: Zone, tier: str) -> None:
    payload = zone_sync_payload(clinic, zone, tier)
    await ws_manager.broadcast_zone_state(
        clinic.id,
        paired_device_id(zone),
        payload["zone"],
        payload["clinic"],
        payload["schedules"],
    )


async def load_clinic_zones(db: AsyncSession, clinic_id: str) -> list[Zone]:
    res = await db.execute(
        select(Zone)
        .options(selectinload(Zone.kiosk_device), selectinload(Zone.schedules))
        .where(Zone.clinic_id == clinic_id)
        .order_by(Zone.name.asc())
        .execution_options(populate_existing=True)
    )
    return list(res.scalars().all())


async def broadcast_clinic_zones(db: AsyncSession, clinic: Clinic, tier: str) -> list[Zone]:
    zones = await load_clinic_zones(db, clinic.id)
    for zone in zones:
        await broadcast_zone(clinic, zone, tier)
    return zones

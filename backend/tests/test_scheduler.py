"""Server-side schedule evaluation (app.services.scheduler)."""

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest
from sqlalchemy import select, update

from app.models.entities import Clinic, Zone, utcnow
from app.services.scheduler import clinic_zoneinfo, evaluate_due_schedules, latest_firing

API = "/api/v1"
SEOUL = ZoneInfo("Asia/Seoul")
EVERY_DAY = [0, 1, 2, 3, 4, 5, 6]


def _rule(days, start, **extra):
    return SimpleNamespace(is_active=extra.pop("is_active", True), days_of_week=days, start_time=start, **extra)


# ── Pure firing computation ───────────────────────────────────────────────────


def test_latest_firing_uses_clinic_timezone():
    monday_0900 = _rule([1], "09:00")  # ISO: 1 = Monday
    now = datetime(2026, 12, 7, 0, 30, tzinfo=timezone.utc)  # Mon 09:30 KST / Sun 19:30 EST

    _, fired = latest_firing([monday_0900], now, SEOUL)
    assert fired == datetime(2026, 12, 7, 0, 0, tzinfo=timezone.utc)

    _, fired_ny = latest_firing([monday_0900], now, ZoneInfo("America/New_York"))
    assert fired_ny == datetime(2026, 11, 30, 14, 0, tzinfo=timezone.utc)  # previous Monday 09:00 EST


def test_latest_firing_picks_most_recent_and_skips_future_and_inactive():
    morning = _rule(EVERY_DAY, "09:00")
    evening = _rule(EVERY_DAY, "19:00")
    inactive = _rule(EVERY_DAY, "10:00", is_active=False)
    now = datetime(2026, 12, 7, 12, 0, tzinfo=SEOUL)

    rule, fired = latest_firing([evening, morning, inactive], now, SEOUL)
    assert rule is morning
    assert fired == datetime(2026, 12, 7, 9, 0, tzinfo=SEOUL)

    rule, fired = latest_firing([evening, morning], datetime(2026, 12, 7, 8, 0, tzinfo=SEOUL), SEOUL)
    assert rule is evening and fired == datetime(2026, 12, 6, 19, 0, tzinfo=SEOUL)

    assert latest_firing([inactive, _rule([], "09:00")], now, SEOUL) is None


def test_sunday_accepts_iso_7_and_legacy_0():
    now = datetime(2026, 12, 6, 12, 0, tzinfo=SEOUL)  # Sunday
    for day in (7, 0):
        _, fired = latest_firing([_rule([day], "09:00")], now, SEOUL)
        assert fired == datetime(2026, 12, 6, 9, 0, tzinfo=SEOUL)


def test_unknown_timezone_falls_back_to_seoul():
    assert clinic_zoneinfo("Mars/Olympus_Mons").key == "Asia/Seoul"
    assert clinic_zoneinfo("").key == "Asia/Seoul"


# ── DB + broadcast integration ───────────────────────────────────────────────


@pytest.fixture
def owner(api):
    o = api.signup()
    o["zone_id"] = api.first_zone_id(o["headers"])
    return o


def _future_local(hour: int, minute: int, days_ahead: int = 2) -> datetime:
    """A wall-clock time in Seoul safely after every `updated_at` written during the test."""
    local = (utcnow() + timedelta(days=days_ahead)).astimezone(SEOUL)
    return local.replace(hour=hour, minute=minute, second=0, microsecond=0)


def _evaluate(api, now: datetime) -> list[str]:
    return api.client.portal.call(evaluate_due_schedules, now)


def _zone(api, zone_id: str) -> Zone:
    async def _load(session):
        return (await session.execute(select(Zone).where(Zone.id == zone_id))).scalar_one()

    return api.db(_load)


def test_evaluate_applies_due_schedule_once_and_broadcasts(client, api, owner):
    h, zone_id = owner["headers"], owner["zone_id"]
    created = client.post(
        f"{API}/zones/{zone_id}/schedules",
        headers=h,
        json={
            "days_of_week": EVERY_DAY,
            "start_time": "10:00",
            "space_mode": "deep_sea",
            "masking_level": 91,
            "piano_density": 12,
            "is_playing": False,
        },
    )
    assert created.status_code == 201, created.text
    reg = api.paired_kiosk(h, zone_id)
    now = _future_local(10, 30)

    with client.websocket_connect(f"/ws/kiosk?token={reg['device_token']}") as kiosk:
        assert kiosk.receive_json()["type"] == "STATE_SYNC"
        with client.websocket_connect(f"/ws/remote?token={owner['access_token']}") as remote:
            assert _evaluate(api, now) == [zone_id]

            sync = kiosk.receive_json()
            assert sync["type"] == "STATE_SYNC"
            assert sync["zone"]["space_mode"] == "deep_sea"
            assert sync["zone"]["masking_level"] == 91
            assert sync["zone"]["piano_density"] == 12
            assert sync["zone"]["is_playing"] is False
            assert sync["zone"]["updated_at"] is not None

            remote_msg = remote.receive_json()
            assert remote_msg["type"] == "STATE_SYNC" and remote_msg["zone"]["id"] == zone_id

            # Same firing is never re-applied.
            assert _evaluate(api, now + timedelta(minutes=5)) == []
            remote.send_json({"type": "PING"})
            assert remote.receive_json()["type"] == "PONG"

    zone = api.zones(h)[0]
    assert zone["space_mode"] == "deep_sea" and zone["is_playing"] is False
    assert "updated_at" in zone


def test_manual_change_after_firing_wins_until_next_firing(client, api, owner):
    h, zone_id = owner["headers"], owner["zone_id"]
    client.post(
        f"{API}/zones/{zone_id}/schedules",
        headers=h,
        json={"days_of_week": EVERY_DAY, "start_time": "10:00", "space_mode": "canyon", "is_playing": False},
    )
    now = _future_local(10, 30)
    assert _evaluate(api, now) == [zone_id]

    # Simulate a manual override made after the 10:00 firing.
    async def _override(session):
        await session.execute(
            update(Zone)
            .where(Zone.id == zone_id)
            .values(is_playing=True, updated_at=(now + timedelta(minutes=5)).astimezone(timezone.utc))
        )

    api.db(_override)
    assert _evaluate(api, now + timedelta(minutes=10)) == []
    assert _zone(api, zone_id).is_playing is True

    # Next day's 10:00 firing applies again.
    assert _evaluate(api, now + timedelta(days=1)) == [zone_id]
    assert _zone(api, zone_id).is_playing is False


def test_evaluate_respects_clinic_timezone(client, api, owner):
    h, zone_id = owner["headers"], owner["zone_id"]
    base_schedules = f"{API}/zones/{zone_id}/schedules"
    for existing in client.get(base_schedules, headers=h).json():  # drop the default 09:00 rule
        assert client.delete(f"{base_schedules}/{existing['id']}", headers=h).status_code == 204

    ny = ZoneInfo("America/New_York")
    base = (utcnow() + timedelta(days=2)).astimezone(ny).replace(second=0, microsecond=0)
    # Only the New York weekday of `base` (Sunday stored as legacy 0; the API validates 0..6).
    created = client.post(
        base_schedules,
        headers=h,
        json={"days_of_week": [base.isoweekday() % 7], "start_time": "23:00", "space_mode": "blue_sky"},
    )
    assert created.status_code == 201, created.text

    async def _set_tz(session):
        await session.execute(update(Clinic).where(Clinic.id == owner["clinic_id"]).values(timezone="America/New_York"))

    api.db(_set_tz)
    # 22:30 in New York: 23:00 has not fired yet that day. (Read as Seoul time it would already
    # have fired — 22:30 NY is the next day around noon in Seoul.)
    assert _evaluate(api, base.replace(hour=22, minute=30)) == []
    assert _zone(api, zone_id).space_mode == "cloud"

    assert _evaluate(api, base.replace(hour=23, minute=5)) == [zone_id]
    assert _zone(api, zone_id).space_mode == "blue_sky"


def test_evaluate_skips_clinics_without_schedule_feature(client, api, owner):
    h, zone_id = owner["headers"], owner["zone_id"]
    client.post(
        f"{API}/zones/{zone_id}/schedules",
        headers=h,
        json={"days_of_week": EVERY_DAY, "start_time": "10:00", "space_mode": "canyon"},
    )
    assert api.issue_key(h, plan_tier="solo").status_code == 200
    assert _evaluate(api, _future_local(10, 30)) == []
    assert _zone(api, zone_id).space_mode == "cloud"

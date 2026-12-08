"""Room Calibration AI backend: migration, strict profile validation, REST lifecycle, plan gating,
tenant isolation and the `/ws/remote` ↔ `/ws/kiosk` calibration session relay
(docs/ROOM_CALIBRATION_AI_DESIGN.md §6.1–§6.5, §8 C7)."""

import asyncio
import copy
import json
import time
from datetime import timedelta
from pathlib import Path

import pytest
from alembic import command
from pydantic import ValidationError
from sqlalchemy import create_engine, inspect, select, update
from starlette.websockets import WebSocketDisconnect

from app.migrate import alembic_config, migrate
from app.models.entities import Subscription, Zone, utcnow
from app.schemas import dto as dto_module
from app.schemas.dto import RoomCalibrationProfileDto
from app.ws.manager import CALIBRATION_TTL_SECONDS, ConnectionManager, ws_manager

API = "/api/v1"
CAL_COLUMNS = {"calibration_enabled", "calibration_profile", "calibration_backup"}
DUAL_ONLY = ("leakage_type", "estimated_sti_before", "estimated_sti_after", "privacy_grade")


# ── Helpers ───────────────────────────────────────────────────────────────────


def make_profile(mode: str = "dual", **overrides) -> dict:
    profile = {
        "version": 1,
        "mode": mode,
        "solver_id": "dsp-sti-v1",
        "calibrated_at": "2026-12-07T09:30:00Z",
        "eq_bands": [
            {"freq": 200, "q": 1.0, "gain_db": -1.2},
            {"freq": 360, "q": 1.2, "gain_db": -3.4},
            {"freq": 650, "q": 1.2, "gain_db": 0.8},
            {"freq": 1150, "q": 1.3, "gain_db": 1.6},
            {"freq": 2000, "q": 1.3, "gain_db": -2.1},
            {"freq": 3200, "q": 1.1, "gain_db": -1.5},
        ],
        "masker_offsets": {
            "ceiling_hz_delta": 220,
            "tilt_db_delta": 0.4,
            "body_peak_db_delta": 0.6,
            "texture_rel_db_delta": 0.8,
        },
        "piano_reverb": {"wet_scale": 0.72, "rt60_scale": 0.82},
        "preference_axes": {"masking": 0.2, "warmth": 0.35, "piano": 0.0},
        "recommended": {"space_mode": "canyon", "masking_level": 72, "piano_density": 50, "master_volume": 68},
        "diagnostics": {
            "room_rt60_sec": 0.96,
            "delay_ms": 142.0,
            "is_bluetooth": True,
            "thd_percent": 2.4,
            "safe_max_volume": 85,
            "speaker_class": "standard_bt",
            "leakage_type": "high_mid_gap",
            "estimated_sti_before": 0.34,
            "estimated_sti_after": 0.16,
            "privacy_grade": "A+",
            "tips": ["high_mid_door_placement", "high_reverb_piano_tamed"],
        },
    }
    profile.update(overrides)
    return profile


def _set_subscription(api, clinic_id: str, **values) -> None:
    async def _apply(session):
        await session.execute(update(Subscription).where(Subscription.clinic_id == clinic_id).values(**values))

    api.db(_apply)


def _expire(api, clinic_id: str) -> None:
    _set_subscription(api, clinic_id, trial_ends_at=utcnow() - timedelta(minutes=1))


def _db_zone(api, zone_id: str) -> dict:
    async def _read(session):
        zone = (await session.execute(select(Zone).where(Zone.id == zone_id))).scalar_one()
        return {
            "enabled": zone.calibration_enabled,
            "profile": copy.deepcopy(zone.calibration_profile),
            "backup": copy.deepcopy(zone.calibration_backup),
            "space_mode": zone.space_mode,
            "master_volume": zone.master_volume,
        }

    return api.db(_read)


def _zone(api, owner, zone_id: str | None = None) -> dict:
    zone_id = zone_id or owner["zone_id"]
    return next(z for z in api.zones(owner["headers"]) if z["id"] == zone_id)


def _put(
    client, owner, profile: dict, apply_recommended: bool = False, zone_id: str | None = None, session_id=None
):
    body = {"profile": profile, "apply_recommended": apply_recommended}
    if session_id is not None:
        body["session_id"] = session_id
    return client.put(f"{API}/zones/{zone_id or owner['zone_id']}/calibration", headers=owner["headers"], json=body)


def recv_type(ws, msg_type: str, limit: int = 10) -> dict:
    """Read until a message of `msg_type` arrives (skipping unrelated broadcasts)."""
    for _ in range(limit):
        msg = ws.receive_json()
        if msg["type"] == msg_type:
            return msg
    raise AssertionError(f"{msg_type} not received")


def sync_kiosk(kiosk, *remotes) -> None:
    """Barrier: a HEARTBEAT is handled only after every earlier kiosk message was processed.

    Each remote's next message must be the heartbeat's DEVICE_STATUS — proving earlier
    (spoofed/invalid) kiosk messages produced no broadcast.
    """
    kiosk.send_json({"type": "HEARTBEAT"})
    assert kiosk.receive_json()["type"] == "HEARTBEAT_ACK"
    for remote in remotes:
        assert remote.receive_json()["type"] == "DEVICE_STATUS"


def ping(remote) -> None:
    remote.send_json({"type": "PING"})
    assert remote.receive_json()["type"] == "PONG"


def wait_for(predicate, timeout: float = 2.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.01)
    raise AssertionError("condition not met in time")


@pytest.fixture
def owner(api):
    o = api.signup()
    o["zone_id"] = api.first_zone_id(o["headers"])
    return o


@pytest.fixture
def live(client, api, owner):
    """Paired kiosk + remote connected; initial STATE_SYNC/DEVICE_STATUS drained."""
    reg = api.paired_kiosk(owner["headers"], owner["zone_id"])
    with client.websocket_connect(f"/ws/remote?token={owner['access_token']}") as remote:
        with client.websocket_connect(f"/ws/kiosk?token={reg['device_token']}") as kiosk:
            assert kiosk.receive_json()["type"] == "STATE_SYNC"
            assert remote.receive_json()["type"] == "DEVICE_STATUS"
            yield {"remote": remote, "kiosk": kiosk, "reg": reg}


def start(remote, kiosk, zone_id: str, mode: str = "single", request_id="r1") -> str:
    remote.send_json({"type": "CALIBRATION_START", "zone_id": zone_id, "mode": mode, "request_id": request_id})
    cmd = recv_type(kiosk, "CALIBRATION_START")
    assert cmd["zone_id"] == zone_id and cmd["mode"] == mode
    started = recv_type(remote, "CALIBRATION_STARTED")
    assert started["request_id"] == request_id and started["session_id"] == cmd["session_id"]
    assert started["mode"] == mode and started["zone_id"] == zone_id
    return cmd["session_id"]


# ── Alembic 0003 ──────────────────────────────────────────────────────────────


def _zone_columns(db: Path) -> set[str]:
    engine = create_engine(f"sqlite:///{db}")
    try:
        return {c["name"] for c in inspect(engine).get_columns("zones")}
    finally:
        engine.dispose()


def test_alembic_0003_upgrade_downgrade_idempotent(tmp_path):
    db = tmp_path / "cal.db"
    url = f"sqlite+aiosqlite:///{db}"
    migrate(url)
    assert CAL_COLUMNS <= _zone_columns(db)

    cfg = alembic_config(url)
    command.downgrade(cfg, "0002_cancel_at_period_end")
    assert not (CAL_COLUMNS & _zone_columns(db))

    command.upgrade(cfg, "head")
    assert CAL_COLUMNS <= _zone_columns(db)
    command.upgrade(cfg, "head")  # no-op at head

    # Columns already present (adopted create_all DB) but version stamped at 0002: upgrade must not fail.
    command.stamp(cfg, "0002_cancel_at_period_end")
    command.upgrade(cfg, "head")
    assert CAL_COLUMNS <= _zone_columns(db)

    # Downgrade twice from a column-less state is also safe.
    command.downgrade(cfg, "0002_cancel_at_period_end")
    command.stamp(cfg, "0003_zone_calibration")
    command.downgrade(cfg, "0002_cancel_at_period_end")
    assert not (CAL_COLUMNS & _zone_columns(db))


# ── Strict Pydantic validation ────────────────────────────────────────────────


def _band(profile: dict, freq: int) -> dict:
    return next(b for b in profile["eq_bands"] if b["freq"] == freq)


def _mut_nan(p):
    p["eq_bands"][0]["gain_db"] = float("nan")


def _mut_inf(p):
    p["masker_offsets"]["tilt_db_delta"] = float("inf")


def _mut_extra_top(p):
    p["evil"] = "<script>"


def _mut_extra_band(p):
    p["eq_bands"][2]["type"] = "peaking"


def _mut_wrong_freq(p):
    p["eq_bands"][0]["freq"] = 250


def _mut_dup_freq(p):
    p["eq_bands"][1]["freq"] = 200


def _mut_five_bands(p):
    p["eq_bands"].pop()


def _mut_2k_cap(p):
    _band(p, 2000)["gain_db"] = 2.5


def _mut_3k2_cap(p):
    _band(p, 3200)["gain_db"] = 2.0


def _mut_small_portable(p):
    p["diagnostics"].update(speaker_class="small_portable", safe_max_volume=75)
    p["recommended"]["master_volume"] = 60
    _band(p, 200)["gain_db"] = 0.5


def _mut_speaker_limit(p):
    p["diagnostics"]["safe_max_volume"] = 92  # standard_bt limit is 90


def _mut_master_over_safe(p):
    p["recommended"]["master_volume"] = 86


def _mut_tips(p):
    p["diagnostics"]["tips"] = [
        "high_mid_door_placement",
        "low_mid_wall_placement",
        "bluetooth_delay_detected",
        "ambient_noise_unsteady",
    ]


def _mut_unknown_tip(p):
    p["diagnostics"]["tips"] = ["<img onerror=alert(1)>"]


def _mut_numeric_string(p):
    p["eq_bands"][0]["gain_db"] = "1.0"


def _mut_version(p):
    p["version"] = 2


def _mut_gain_range(p):
    p["eq_bands"][0]["gain_db"] = -7.0


def _mut_bool_volume(p):
    p["recommended"]["master_volume"] = True


ADVERSARIAL = [
    _mut_nan,
    _mut_inf,
    _mut_extra_top,
    _mut_extra_band,
    _mut_wrong_freq,
    _mut_dup_freq,
    _mut_five_bands,
    _mut_2k_cap,
    _mut_3k2_cap,
    _mut_small_portable,
    _mut_speaker_limit,
    _mut_master_over_safe,
    _mut_tips,
    _mut_unknown_tip,
    _mut_numeric_string,
    _mut_version,
    _mut_gain_range,
    _mut_bool_volume,
]


@pytest.mark.parametrize("mutate", ADVERSARIAL, ids=[m.__name__[5:] for m in ADVERSARIAL])
def test_profile_rejects_adversarial_payload(mutate):
    profile = make_profile()
    mutate(profile)
    with pytest.raises(ValidationError):
        RoomCalibrationProfileDto.model_validate(profile)


def test_profile_size_cap(monkeypatch):
    RoomCalibrationProfileDto.model_validate(make_profile())
    monkeypatch.setattr(dto_module, "CALIBRATION_MAX_BYTES", 512)
    with pytest.raises(ValidationError, match="바이트"):
        RoomCalibrationProfileDto.model_validate(make_profile())


def test_profile_normalizes_eq_order_grade_and_tips():
    profile = make_profile()
    profile["eq_bands"].reverse()
    profile["diagnostics"].update(
        estimated_sti_after=0.5,
        privacy_grade="A+",  # spoofed
        tips=["high_mid_door_placement", "high_mid_door_placement", "bluetooth_delay_detected"],
    )
    out = RoomCalibrationProfileDto.model_validate(profile).model_dump(mode="json")
    assert [b["freq"] for b in out["eq_bands"]] == [200, 360, 650, 1150, 2000, 3200]
    assert out["eq_bands"][0]["gain_db"] == -1.2
    assert out["diagnostics"]["privacy_grade"] == "C"
    assert out["diagnostics"]["tips"] == ["high_mid_door_placement", "bluetooth_delay_detected"]

    # Small portable speaker within caps is fine.
    ok = make_profile()
    ok["diagnostics"].update(speaker_class="small_portable", safe_max_volume=80)
    ok["recommended"]["master_volume"] = 80
    _band(ok, 200)["gain_db"] = 0.0
    _band(ok, 360)["gain_db"] = 1.5
    RoomCalibrationProfileDto.model_validate(ok)


# ── REST lifecycle ────────────────────────────────────────────────────────────


def test_rest_save_toggle_rollback_delete_with_state_sync(client, api, owner):
    h, zid = owner["headers"], owner["zone_id"]
    reg = api.paired_kiosk(h, zid)

    # Toggle ON without a profile is rejected; rollback without backup conflicts.
    assert client.patch(f"{API}/zones/{zid}/calibration/toggle", headers=h, json={"enabled": True}).status_code == 400
    assert client.post(f"{API}/zones/{zid}/calibration/rollback", headers=h).status_code == 409
    assert _put(client, owner, {**make_profile(), "evil": 1}).status_code == 422
    assert client.patch(f"{API}/zones/{zid}/calibration/toggle", headers=h, json={"enabled": "maybe"}).status_code == 422

    with client.websocket_connect(f"/ws/kiosk?token={reg['device_token']}") as kiosk:
        assert kiosk.receive_json()["type"] == "STATE_SYNC"

        first = make_profile()
        res = _put(client, owner, first)  # without apply_recommended
        assert res.status_code == 200, res.text
        body = res.json()
        assert body["calibration_enabled"] is True and body["has_calibration_backup"] is False
        assert body["calibration_profile"]["diagnostics"]["leakage_type"] == "high_mid_gap"
        assert body["space_mode"] == "cloud" and body["master_volume"] != 68
        sync = kiosk.receive_json()
        assert sync["type"] == "STATE_SYNC" and sync["zone"]["calibration_enabled"] is True
        assert sync["zone"]["calibration_profile"]["eq_bands"][0]["freq"] == 200

        second = make_profile(mode="single")
        second["eq_bands"][0]["gain_db"] = -4.0
        res = _put(client, owner, second, apply_recommended=True)
        assert res.status_code == 200
        body = res.json()
        assert body["space_mode"] == "canyon" and body["masking_level"] == 72
        assert body["piano_density"] == 50 and body["master_volume"] == 68
        assert body["has_calibration_backup"] is True
        assert kiosk.receive_json()["zone"]["calibration_profile"]["mode"] == "single"
        db = _db_zone(api, zid)
        assert db["profile"]["mode"] == "single" and db["backup"]["mode"] == "dual"

        # Toggle OFF / ON
        res = client.patch(f"{API}/zones/{zid}/calibration/toggle", headers=h, json={"enabled": False})
        assert res.status_code == 200 and res.json()["calibration_enabled"] is False
        assert kiosk.receive_json()["zone"]["calibration_enabled"] is False
        assert _db_zone(api, zid)["profile"] is not None  # OFF keeps the profile
        res = client.patch(f"{API}/zones/{zid}/calibration/toggle", headers=h, json={"enabled": True})
        assert res.json()["calibration_enabled"] is True
        kiosk.receive_json()

        # Rollback is a one-way restore: the backup is consumed, a second call is 409 (no redo).
        res = client.post(f"{API}/zones/{zid}/calibration/rollback", headers=h)
        assert res.status_code == 200 and res.json()["calibration_profile"]["mode"] == "dual"
        assert res.json()["has_calibration_backup"] is False
        assert kiosk.receive_json()["zone"]["calibration_profile"]["mode"] == "dual"
        db = _db_zone(api, zid)
        assert db["profile"]["mode"] == "dual" and db["backup"] is None and db["enabled"] is True
        assert client.post(f"{API}/zones/{zid}/calibration/rollback", headers=h).status_code == 409
        assert _db_zone(api, zid)["profile"]["mode"] == "dual"

        # Bootstrap hydrates the offline PWA with the applied profile.
        boot = client.get(f"{API}/kiosks/me/bootstrap", headers={"X-Device-Token": reg["device_token"]}).json()
        assert boot["zone"]["calibration_enabled"] is True
        assert boot["zone"]["calibration_profile"]["eq_bands"][0]["gain_db"] == -1.2

        # DELETE clears all three.
        res = client.delete(f"{API}/zones/{zid}/calibration", headers=h)
        assert res.status_code == 200
        body = res.json()
        assert body["calibration_enabled"] is False and body["calibration_profile"] is None
        assert body["has_calibration_backup"] is False
        assert kiosk.receive_json()["zone"]["calibration_profile"] is None
        assert _db_zone(api, zid) | {"space_mode": None, "master_volume": None} == {
            "enabled": False,
            "profile": None,
            "backup": None,
            "space_mode": None,
            "master_volume": None,
        }
        assert client.post(f"{API}/zones/{zid}/calibration/rollback", headers=h).status_code == 409


# ── Plan gating ───────────────────────────────────────────────────────────────


@pytest.mark.parametrize("tier", ["trial", "clinic"])
def test_trial_and_clinic_have_full_calibration(client, api, owner, tier):
    if tier == "clinic":
        assert api.issue_key(owner["headers"], plan_tier="clinic").status_code == 200
    features = api.subscription(owner["headers"])["features"]
    assert features["room_calibration_basic"] is True and features["room_calibration_dual"] is True
    assert _put(client, owner, make_profile(mode="single")).status_code == 200
    res = _put(client, owner, make_profile(mode="dual"))
    assert res.status_code == 200
    diag = res.json()["calibration_profile"]["diagnostics"]
    assert diag["leakage_type"] == "high_mid_gap" and diag["privacy_grade"] == "A+"
    assert diag["tips"] == ["high_mid_door_placement", "high_reverb_piano_tamed"]


def test_solo_single_only_and_diagnostics_filtered_without_mutating_db(client, api, owner):
    h = owner["headers"]
    # Saved during trial with full Mode B diagnostics.
    assert _put(client, owner, make_profile(mode="dual")).status_code == 200
    assert api.issue_key(h, plan_tier="solo").status_code == 200
    features = api.subscription(h)["features"]
    assert features["room_calibration_basic"] is True and features["room_calibration_dual"] is False

    diag = _zone(api, owner)["calibration_profile"]["diagnostics"]
    for key in DUAL_ONLY:
        assert diag[key] is None
    assert diag["tips"] == []
    assert diag["room_rt60_sec"] == 0.96 and diag["speaker_class"] == "standard_bt"
    assert diag["safe_max_volume"] == 85 and diag["is_bluetooth"] is True
    # DB untouched.
    assert _db_zone(api, owner["zone_id"])["profile"]["diagnostics"]["leakage_type"] == "high_mid_gap"

    assert _put(client, owner, make_profile(mode="dual")).status_code == 403
    res = _put(client, owner, make_profile(mode="single"))
    assert res.status_code == 200
    assert res.json()["calibration_profile"]["diagnostics"]["leakage_type"] is None
    assert client.post(f"{API}/zones/{owner['zone_id']}/calibration/rollback", headers=h).status_code == 200

    # Upgrade restores the full report from the stored (unfiltered) profile.
    assert client.patch(f"{API}/billing/plan", headers=h, json={"plan_tier": "clinic"}).status_code == 200
    diag = _zone(api, owner)["calibration_profile"]["diagnostics"]
    assert diag["leakage_type"] == "high_mid_gap" and diag["privacy_grade"] == "A+"
    assert diag["tips"] == ["high_mid_door_placement", "high_reverb_piano_tamed"]


def test_expired_blocks_new_calibration_but_keeps_applied_profile(client, api, owner):
    h, zid = owner["headers"], owner["zone_id"]
    assert _put(client, owner, make_profile(mode="single")).status_code == 200
    assert _put(client, owner, make_profile(mode="dual")).status_code == 200
    _expire(api, owner["clinic_id"])
    assert api.subscription(h)["effective_tier"] == "expired"

    zone = _zone(api, owner)
    assert zone["calibration_enabled"] is True
    assert zone["calibration_profile"]["eq_bands"][1]["gain_db"] == -3.4  # DSP fields kept

    assert _put(client, owner, make_profile(mode="single")).status_code == 403
    assert client.post(f"{API}/zones/{zid}/calibration/rollback", headers=h).status_code == 403
    assert _db_zone(api, zid)["profile"]["mode"] == "dual"

    res = client.patch(f"{API}/zones/{zid}/calibration/toggle", headers=h, json={"enabled": False})
    assert res.status_code == 200 and res.json()["calibration_enabled"] is False
    res = client.delete(f"{API}/zones/{zid}/calibration", headers=h)
    assert res.status_code == 200 and res.json()["calibration_profile"] is None


# ── Cross-tenant isolation ────────────────────────────────────────────────────


def test_cross_tenant_rest_isolation(client, api, owner):
    assert _put(client, owner, make_profile()).status_code == 200
    assert _put(client, owner, make_profile(mode="single")).status_code == 200
    other = api.signup()
    zid, h = owner["zone_id"], other["headers"]
    assert _put(client, other, make_profile(), zone_id=zid).status_code == 404
    assert client.patch(f"{API}/zones/{zid}/calibration/toggle", headers=h, json={"enabled": False}).status_code == 404
    assert client.post(f"{API}/zones/{zid}/calibration/rollback", headers=h).status_code == 404
    assert client.delete(f"{API}/zones/{zid}/calibration", headers=h).status_code == 404
    db = _db_zone(api, zid)
    assert db["enabled"] is True and db["profile"]["mode"] == "single" and db["backup"]["mode"] == "dual"


def test_cross_tenant_ws_isolation(client, api, owner, live):
    remote, kiosk = live["remote"], live["kiosk"]
    sid = start(remote, kiosk, owner["zone_id"])
    other = api.signup()
    with client.websocket_connect(f"/ws/remote?token={other['access_token']}") as intruder:
        intruder.send_json({"type": "CALIBRATION_START", "zone_id": owner["zone_id"], "mode": "single"})
        assert intruder.receive_json()["code"] == "zone_not_found"
        for msg_type in ("CALIBRATION_PREVIEW", "CALIBRATION_LEAKAGE_READY", "CALIBRATION_ABORT"):
            intruder.send_json({"type": msg_type, "zone_id": owner["zone_id"], "session_id": sid, "profile": "bypass"})
            err = intruder.receive_json()
            assert err["type"] == "COMMAND_ERROR" and err["code"] == "session_not_found"
    assert ws_manager.get_calibration(owner["zone_id"], sid) is not None
    ping(remote)  # nothing leaked to the owner's remote either


# ── WS Mode A ─────────────────────────────────────────────────────────────────


def test_ws_mode_a_full_flow(client, api, owner, live):
    remote, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]

    remote.send_json({"type": "CALIBRATION_START", "zone_id": zid, "mode": "triple", "request_id": 1})
    assert remote.receive_json()["code"] == "validation_error"
    remote.send_json({"type": "CALIBRATION_START", "mode": "single"})
    assert remote.receive_json()["code"] == "invalid_zone_id"

    sid = start(remote, kiosk, zid, "single")
    assert ws_manager.calibration_sessions[zid].mode == "single"

    kiosk.send_json(
        {"type": "CALIBRATION_STATUS", "session_id": sid, "stage": "measuring_ambient", "progress": 150, "detail": "x" * 500}
    )
    status = remote.receive_json()
    assert status == {
        "type": "CALIBRATION_STATUS",
        "zone_id": zid,
        "session_id": sid,
        "stage": "measuring_ambient",
        "progress": 100,
        "detail": "x" * 240,
    }
    kiosk.send_json({"type": "CALIBRATION_STATUS", "session_id": sid, "stage": "measuring_sweep", "progress": -3.7})
    status = remote.receive_json()
    assert status["progress"] == 0 and status["detail"] is None

    # Unknown stage / non-numeric progress / missing session id are dropped.
    kiosk.send_json({"type": "CALIBRATION_STATUS", "session_id": sid, "stage": "exfiltrate", "progress": 10})
    kiosk.send_json({"type": "CALIBRATION_STATUS", "session_id": sid, "stage": "solving", "progress": "10"})
    kiosk.send_json({"type": "CALIBRATION_STATUS", "stage": "solving", "progress": 10})
    sync_kiosk(kiosk, remote)

    draft = make_profile(mode="single")
    draft["eq_bands"].reverse()
    kiosk.send_json({"type": "CALIBRATION_RESULT", "zone_id": zid, "session_id": sid, "draft_profile": draft})
    result = remote.receive_json()
    assert result["type"] == "CALIBRATION_RESULT" and result["session_id"] == sid
    assert [b["freq"] for b in result["draft_profile"]["eq_bands"]] == [200, 360, 650, 1150, 2000, 3200]
    assert result["draft_profile"]["diagnostics"]["leakage_type"] == "high_mid_gap"  # trial = full
    assert zid in ws_manager.calibration_sessions  # still alive for A/B tuning

    remote.send_json({"type": "CALIBRATION_PREVIEW", "zone_id": zid, "session_id": sid, "profile": result["draft_profile"]})
    preview = kiosk.receive_json()
    assert preview["type"] == "CALIBRATION_PREVIEW" and preview["session_id"] == sid
    assert preview["profile"]["eq_bands"] == result["draft_profile"]["eq_bands"]
    for value in ("bypass", "off", None):
        remote.send_json({"type": "CALIBRATION_PREVIEW", "zone_id": zid, "session_id": sid, "profile": value})
        assert kiosk.receive_json()["profile"] == value
    bad = make_profile()
    bad["eq_bands"][0]["gain_db"] = 9
    remote.send_json({"type": "CALIBRATION_PREVIEW", "zone_id": zid, "session_id": sid, "profile": bad, "request_id": "p"})
    err = remote.receive_json()
    assert err["code"] == "validation_error" and err["request_id"] == "p"
    remote.send_json({"type": "CALIBRATION_PREVIEW", "zone_id": zid, "session_id": sid, "profile": 42})
    assert remote.receive_json()["code"] == "validation_error"
    remote.send_json({"type": "CALIBRATION_PREVIEW", "zone_id": zid, "session_id": "nope", "profile": "off"})
    assert remote.receive_json()["code"] == "session_not_found"
    remote.send_json({"type": "CALIBRATION_PREVIEW", "zone_id": zid, "profile": "off"})
    assert remote.receive_json()["code"] == "invalid_session_id"
    remote.send_json({"type": "CALIBRATION_LEAKAGE_READY", "zone_id": zid, "session_id": sid})
    assert remote.receive_json()["code"] == "invalid_mode"

    # Committing via PUT completes the session; STATE_SYNC carries the final profile.
    res = _put(client, owner, result["draft_profile"], session_id=sid)
    assert res.status_code == 200, res.text
    assert zid not in ws_manager.calibration_sessions
    assert kiosk.receive_json()["type"] == "STATE_SYNC"
    assert remote.receive_json()["type"] == "STATE_SYNC"

    # Stale session relays are now rejected.
    kiosk.send_json({"type": "CALIBRATION_STATUS", "session_id": sid, "stage": "applied", "progress": 100})
    sync_kiosk(kiosk, remote)
    remote.send_json({"type": "CALIBRATION_PREVIEW", "zone_id": zid, "session_id": sid, "profile": "off"})
    assert remote.receive_json()["code"] == "session_not_found"


def test_ws_terminal_status_and_remote_abort(client, api, owner, live):
    remote, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    sid = start(remote, kiosk, zid)
    kiosk.send_json({"type": "CALIBRATION_STATUS", "session_id": sid, "stage": "error", "progress": 30, "detail": "mic"})
    assert remote.receive_json()["stage"] == "error"
    assert zid not in ws_manager.calibration_sessions

    sid = start(remote, kiosk, zid, request_id="r2")
    remote.send_json({"type": "CALIBRATION_ABORT", "zone_id": zid, "session_id": "wrong"})
    assert remote.receive_json()["code"] == "session_not_found"
    remote.send_json({"type": "CALIBRATION_ABORT", "zone_id": zid})  # session_id optional
    assert kiosk.receive_json() == {"type": "CALIBRATION_ABORT", "zone_id": zid, "session_id": sid, "reason": "remote_abort"}
    assert remote.receive_json() == {
        "type": "CALIBRATION_CANCELLED",
        "zone_id": zid,
        "session_id": sid,
        "reason": "remote_abort",
    }
    assert zid not in ws_manager.calibration_sessions


# ── WS Mode B ─────────────────────────────────────────────────────────────────


def test_ws_mode_b_full_flow(client, api, owner, live):
    remote, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    sid = start(remote, kiosk, zid, "dual")

    for stage, progress in (("measuring_ambient", 15), ("measuring_sweep", 45), ("awaiting_room_placement", 65)):
        kiosk.send_json({"type": "CALIBRATION_STATUS", "session_id": sid, "stage": stage, "progress": progress})
        msg = remote.receive_json()
        assert msg["stage"] == stage and msg["progress"] == progress

    remote.send_json({"type": "CALIBRATION_LEAKAGE_READY", "zone_id": zid, "session_id": sid})
    assert kiosk.receive_json() == {"type": "CALIBRATION_START_LEAKAGE", "zone_id": zid, "session_id": sid}

    kiosk.send_json({"type": "CALIBRATION_STATUS", "session_id": sid, "stage": "measuring_leakage", "progress": 75})
    assert remote.receive_json()["stage"] == "measuring_leakage"
    assert remote.receive_json() == {
        "type": "CALIBRATION_PLAY_PROBE",
        "zone_id": zid,
        "session_id": sid,
        "duration_ms": 6000,
    }

    kiosk.send_json({"type": "CALIBRATION_RESULT", "session_id": sid, "draft_profile": make_profile(mode="dual")})
    result = remote.receive_json()
    assert result["type"] == "CALIBRATION_RESULT"
    assert result["draft_profile"]["mode"] == "dual"
    assert result["draft_profile"]["diagnostics"]["privacy_grade"] == "A+"


def test_ws_play_probe_only_to_initiating_remote(client, api, owner, live):
    remote, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    with client.websocket_connect(f"/ws/remote?token={owner['access_token']}") as observer:
        sid = start(remote, kiosk, zid, "dual")
        kiosk.send_json({"type": "CALIBRATION_STATUS", "session_id": sid, "stage": "measuring_leakage", "progress": 75})
        assert observer.receive_json()["type"] == "CALIBRATION_STATUS"
        assert remote.receive_json()["type"] == "CALIBRATION_STATUS"
        assert remote.receive_json()["type"] == "CALIBRATION_PLAY_PROBE"
        ping(observer)  # observer never got the probe


# ── WS security & plan gating ─────────────────────────────────────────────────


def test_ws_solo_plan_gating_and_result_filter(client, api, owner, live):
    remote, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    assert api.issue_key(owner["headers"], plan_tier="solo").status_code == 200
    remote.send_json({"type": "CALIBRATION_START", "zone_id": zid, "mode": "dual", "request_id": "d"})
    err = recv_type(remote, "COMMAND_ERROR")
    assert err["code"] == "plan_forbidden" and err["request_id"] == "d"
    assert zid not in ws_manager.calibration_sessions

    sid = start(remote, kiosk, zid, "single")
    kiosk.send_json({"type": "CALIBRATION_RESULT", "session_id": sid, "draft_profile": make_profile(mode="single")})
    result = recv_type(remote, "CALIBRATION_RESULT")
    diag = result["draft_profile"]["diagnostics"]
    for key in DUAL_ONLY:
        assert diag[key] is None
    assert diag["tips"] == [] and diag["room_rt60_sec"] == 0.96


def test_ws_expired_and_offline_kiosk_rejected(client, api, owner):
    zid = owner["zone_id"]
    with client.websocket_connect(f"/ws/remote?token={owner['access_token']}") as remote:
        # Unpaired zone → kiosk_offline.
        remote.send_json({"type": "CALIBRATION_START", "zone_id": zid, "mode": "single"})
        assert remote.receive_json()["code"] == "kiosk_offline"
        # Paired but not connected → kiosk_offline.
        reg = api.paired_kiosk(owner["headers"], zid)
        assert remote.receive_json()["type"] == "DEVICE_STATUS"
        remote.send_json({"type": "CALIBRATION_START", "zone_id": zid, "mode": "single"})
        assert remote.receive_json()["code"] == "kiosk_offline"

        with client.websocket_connect(f"/ws/kiosk?token={reg['device_token']}") as kiosk:
            assert kiosk.receive_json()["type"] == "STATE_SYNC"
            assert remote.receive_json()["type"] == "DEVICE_STATUS"
            _expire(api, owner["clinic_id"])
            for mode in ("single", "dual"):
                remote.send_json({"type": "CALIBRATION_START", "zone_id": zid, "mode": mode})
                assert remote.receive_json()["code"] == "plan_forbidden"
        assert ws_manager.calibration_sessions == {}


def test_ws_spoofed_kiosk_messages_dropped(client, api, owner, live):
    remote, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    second = client.post(f"{API}/zones", headers=owner["headers"], json={"name": "2번 상담실"}).json()
    reg2 = api.paired_kiosk(owner["headers"], second["id"])
    assert remote.receive_json()["type"] == "DEVICE_STATUS"
    with client.websocket_connect(f"/ws/kiosk?token={reg2['device_token']}") as rogue:
        assert rogue.receive_json()["type"] == "STATE_SYNC"
        assert remote.receive_json()["type"] == "DEVICE_STATUS"
        sid = start(remote, kiosk, zid)

        # Another kiosk of the same clinic replaying the session id/zone.
        for msg in (
            {"type": "CALIBRATION_RESULT", "zone_id": zid, "session_id": sid, "draft_profile": make_profile()},
            {"type": "CALIBRATION_STATUS", "zone_id": zid, "session_id": sid, "stage": "applied", "progress": 100},
        ):
            rogue.send_json(msg)
        sync_kiosk(rogue, remote)
        # The right kiosk with a wrong session id.
        kiosk.send_json({"type": "CALIBRATION_RESULT", "session_id": "forged", "draft_profile": make_profile()})
        kiosk.send_json({"type": "CALIBRATION_STATUS", "session_id": sid + "x", "stage": "solving", "progress": 1})
        sync_kiosk(kiosk, remote)
        assert ws_manager.get_calibration(zid, sid) is not None

    # A kiosk of another clinic is equally ignored.
    other = api.signup()
    reg3 = api.paired_kiosk(other["headers"], api.first_zone_id(other["headers"]))
    with client.websocket_connect(f"/ws/kiosk?token={reg3['device_token']}") as foreign:
        assert foreign.receive_json()["type"] == "STATE_SYNC"
        foreign.send_json({"type": "CALIBRATION_RESULT", "session_id": sid, "draft_profile": make_profile()})
        foreign.send_json({"type": "HEARTBEAT"})
        assert foreign.receive_json()["type"] == "HEARTBEAT_ACK"
    remote.send_json({"type": "PING"})
    seen = []
    while not seen or seen[-1] != "PONG":
        seen.append(remote.receive_json()["type"])
    assert not [t for t in seen if t.startswith("CALIBRATION_")]
    assert ws_manager.get_calibration(zid, sid) is not None


def test_ws_invalid_draft_profile_cancels_session(client, api, owner, live):
    remote, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    sid = start(remote, kiosk, zid)
    bad = make_profile()
    bad["diagnostics"]["safe_max_volume"] = 99
    kiosk.send_json({"type": "CALIBRATION_RESULT", "session_id": sid, "draft_profile": bad})
    assert kiosk.receive_json() == {"type": "CALIBRATION_ABORT", "zone_id": zid, "session_id": sid, "reason": "invalid_profile"}
    assert remote.receive_json() == {
        "type": "CALIBRATION_CANCELLED",
        "zone_id": zid,
        "session_id": sid,
        "reason": "invalid_profile",
    }
    assert zid not in ws_manager.calibration_sessions


def test_ws_second_start_supersedes_first(client, api, owner, live):
    remote, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    first = start(remote, kiosk, zid)
    remote.send_json({"type": "CALIBRATION_START", "zone_id": zid, "mode": "dual", "request_id": "r2"})
    cancelled = remote.receive_json()
    assert cancelled == {"type": "CALIBRATION_CANCELLED", "zone_id": zid, "session_id": first, "reason": "superseded"}
    # Same kiosk: the old session is explicitly ABORTed *before* the new START arrives.
    assert kiosk.receive_json() == {"type": "CALIBRATION_ABORT", "zone_id": zid, "session_id": first, "reason": "superseded"}
    new_cmd = kiosk.receive_json()
    assert new_cmd["type"] == "CALIBRATION_START" and new_cmd["session_id"] != first
    started = remote.receive_json()
    assert started["type"] == "CALIBRATION_STARTED" and started["session_id"] == new_cmd["session_id"]

    kiosk.send_json({"type": "CALIBRATION_STATUS", "session_id": first, "stage": "solving", "progress": 90})
    sync_kiosk(kiosk, remote)
    assert ws_manager.calibration_sessions[zid].session_id == new_cmd["session_id"]


def test_ws_stale_session_errors_echo_session_id(client, api, owner, live):
    """A stale ABORT/PREVIEW error names the stale session so it can't fail the newer live one."""
    remote, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    stale = start(remote, kiosk, zid)
    remote.send_json({"type": "CALIBRATION_ABORT", "zone_id": zid, "session_id": stale})
    assert recv_type(kiosk, "CALIBRATION_ABORT")["session_id"] == stale
    assert recv_type(remote, "CALIBRATION_CANCELLED")["session_id"] == stale
    fresh = start(remote, kiosk, zid, request_id="r2")
    assert fresh != stale

    for msg_type, request_id in (("CALIBRATION_ABORT", "a"), ("CALIBRATION_PREVIEW", "p")):
        remote.send_json(
            {"type": msg_type, "zone_id": zid, "session_id": stale, "profile": "off", "request_id": request_id}
        )
        err = recv_type(remote, "COMMAND_ERROR")
        assert err["code"] == "session_not_found"
        assert err["session_id"] == stale and err["request_id"] == request_id and err["zone_id"] == zid

    # Session-scoped errors on the live session echo the live id.
    remote.send_json({"type": "CALIBRATION_PREVIEW", "zone_id": zid, "session_id": fresh, "profile": 42})
    err = recv_type(remote, "COMMAND_ERROR")
    assert err["code"] == "validation_error" and err["session_id"] == fresh
    # Errors that carry no session keep the legacy shape (no session_id key).
    remote.send_json({"type": "CALIBRATION_PREVIEW", "zone_id": zid, "profile": "off"})
    err = recv_type(remote, "COMMAND_ERROR")
    assert err["code"] == "invalid_session_id" and "session_id" not in err

    # The live session survived the stale errors.
    assert ws_manager.get_calibration(zid, fresh) is not None
    ping(remote)


# ── WS disconnect & TTL cleanup ───────────────────────────────────────────────


def test_kiosk_disconnect_cancels_session(client, api, owner):
    reg = api.paired_kiosk(owner["headers"], owner["zone_id"])
    zid = owner["zone_id"]
    with client.websocket_connect(f"/ws/remote?token={owner['access_token']}") as remote:
        with client.websocket_connect(f"/ws/kiosk?token={reg['device_token']}") as kiosk:
            kiosk.receive_json()
            remote.receive_json()
            sid = start(remote, kiosk, zid)
        assert remote.receive_json() == {
            "type": "CALIBRATION_CANCELLED",
            "zone_id": zid,
            "session_id": sid,
            "reason": "kiosk_disconnected",
        }
        offline = remote.receive_json()
        assert offline["type"] == "DEVICE_STATUS" and offline["online"] is False
    assert ws_manager.calibration_sessions == {}


def test_initiating_remote_disconnect_aborts_kiosk(client, api, owner, live):
    observer, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    with client.websocket_connect(f"/ws/remote?token={owner['access_token']}") as initiator:
        sid = start(initiator, kiosk, zid)
    assert kiosk.receive_json() == {
        "type": "CALIBRATION_ABORT",
        "zone_id": zid,
        "session_id": sid,
        "reason": "remote_disconnected",
    }
    assert recv_type(observer, "CALIBRATION_CANCELLED")["reason"] == "remote_disconnected"
    assert zid not in ws_manager.calibration_sessions


def test_non_initiating_remote_disconnect_keeps_session(client, api, owner, live):
    initiator, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    sid = start(initiator, kiosk, zid)
    with client.websocket_connect(f"/ws/remote?token={owner['access_token']}") as observer:
        ping(observer)
    wait_for(lambda: len(ws_manager.remote_sockets.get(owner["clinic_id"], ())) == 1)
    assert ws_manager.get_calibration(zid, sid) is not None
    kiosk.send_json({"type": "CALIBRATION_STATUS", "session_id": sid, "stage": "pilot", "progress": 5})
    assert initiator.receive_json()["stage"] == "pilot"


def test_unpair_cancels_session(client, api, owner, live):
    remote, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    sid = start(remote, kiosk, zid)
    assert client.post(f"{API}/kiosks/{zid}/unpair", headers=owner["headers"]).status_code == 200
    assert kiosk.receive_json()["type"] == "UNPAIRED"
    status = remote.receive_json()
    assert status["type"] == "DEVICE_STATUS" and status["paired"] is False
    assert remote.receive_json() == {"type": "CALIBRATION_CANCELLED", "zone_id": zid, "session_id": sid, "reason": "unpaired"}
    assert ws_manager.calibration_sessions == {}
    with pytest.raises(WebSocketDisconnect):
        kiosk.receive_json()


def test_repair_and_zone_delete_cancel_session(client, api, owner, live):
    remote, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    sid = start(remote, kiosk, zid)
    reg2 = api.register_kiosk()
    assert api.pair(owner["headers"], reg2["pairing_code"], zid).status_code == 200
    assert kiosk.receive_json()["reason"] == "device_repaired"
    assert recv_type(remote, "CALIBRATION_CANCELLED")["session_id"] == sid
    assert ws_manager.calibration_sessions == {}

    second = client.post(f"{API}/zones", headers=owner["headers"], json={"name": "2번 상담실"}).json()
    reg3 = api.paired_kiosk(owner["headers"], second["id"])
    with client.websocket_connect(f"/ws/kiosk?token={reg3['device_token']}") as k3:
        k3.receive_json()
        sid3 = start(remote, k3, second["id"], request_id="z")
        assert client.delete(f"{API}/zones/{second['id']}", headers=owner["headers"]).status_code == 204
        assert k3.receive_json() == {
            "type": "CALIBRATION_ABORT",
            "zone_id": second["id"],
            "session_id": sid3,
            "reason": "zone_deleted",
        }
        assert recv_type(remote, "CALIBRATION_CANCELLED")["reason"] == "zone_deleted"
    assert ws_manager.calibration_sessions == {}


def test_expired_ttl_rejects_stale_relays(client, api, owner, live):
    remote, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    sid = start(remote, kiosk, zid, "dual")
    ws_manager.calibration_sessions[zid].expires_at = time.monotonic() - 0.001

    kiosk.send_json({"type": "CALIBRATION_STATUS", "session_id": sid, "stage": "solving", "progress": 90})
    # The lookup sweeps & announces the expired session instead of dropping it silently.
    expired = {"zone_id": zid, "session_id": sid, "reason": "expired"}
    assert kiosk.receive_json() == {"type": "CALIBRATION_ABORT", **expired}
    assert remote.receive_json() == {"type": "CALIBRATION_CANCELLED", **expired}
    kiosk.send_json({"type": "CALIBRATION_RESULT", "session_id": sid, "draft_profile": make_profile()})
    sync_kiosk(kiosk, remote)
    for msg_type in ("CALIBRATION_PREVIEW", "CALIBRATION_LEAKAGE_READY"):
        remote.send_json({"type": msg_type, "zone_id": zid, "session_id": sid, "profile": "off"})
        assert remote.receive_json()["code"] == "session_not_found"
    assert ws_manager.calibration_sessions == {}


def test_progress_slides_ttl(client, api, owner, live):
    remote, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    sid = start(remote, kiosk, zid)
    ws_manager.calibration_sessions[zid].expires_at = time.monotonic() + 1.0
    kiosk.send_json({"type": "CALIBRATION_STATUS", "session_id": sid, "stage": "pilot", "progress": 2})
    remote.receive_json()
    assert ws_manager.calibration_sessions[zid].expires_at > time.monotonic() + CALIBRATION_TTL_SECONDS - 5


# ── ConnectionManager unit tests (deterministic, injectable clock) ────────────


class _FakeWs:
    def __init__(self) -> None:
        self.sent: list[dict] = []

    async def send_json(self, payload: dict) -> None:
        self.sent.append(payload)


def test_manager_session_registry_with_injected_clock():
    mgr = ConnectionManager()
    phone_a, phone_b = _FakeWs(), _FakeWs()
    s1, prev = mgr.start_calibration("c1", "z1", "d1", phone_a, "single", ttl=10)
    assert prev is None and len(s1.session_id) >= 32
    s2, _ = mgr.start_calibration("c1", "z2", "d2", phone_b, "dual", ttl=100)

    assert mgr.get_calibration("z1", s1.session_id) is s1
    assert mgr.get_calibration("z1", "wrong") is None
    assert mgr.get_calibration(None) is None

    now = time.monotonic()
    assert mgr.prune_expired_calibrations(now=now + 50) == [s1]
    assert mgr.get_calibration("z1", now=now + 50) is None
    assert mgr.get_calibration("z2", now=now + 50) is s2
    assert mgr.get_calibration("z2", now=now + 200) is None

    s3, _ = mgr.start_calibration("c1", "z3", "d3", phone_a, "single", ttl=1)
    assert mgr.touch_calibration("z3", s3.session_id, ttl=CALIBRATION_TTL_SECONDS)
    assert mgr.get_calibration("z3", now=time.monotonic() + 60) is s3
    assert not mgr.touch_calibration("z3", "bogus")

    s4, superseded = mgr.start_calibration("c1", "z3", "d3", phone_b, "dual")
    assert superseded is s3 and mgr.calibration_sessions["z3"] is s4
    assert mgr.cancel_calibration("z3", s3.session_id) is None
    s5, _ = mgr.start_calibration("c1", "z4", "d3", phone_a, "single")
    assert mgr.cancel_calibrations_for_remote(phone_a) == [s5]
    assert mgr.cancel_calibrations_for_device("d3") == [s4]
    assert mgr.cancel_calibration("z3") is None

    mgr.start_calibration("c1", "z5", "d5", phone_a, "single")
    mgr.reset()
    assert mgr.calibration_sessions == {}


def test_manager_abort_zone_calibration_notifies():
    mgr = ConnectionManager()
    phone, kiosk, observer = _FakeWs(), _FakeWs(), _FakeWs()
    mgr.kiosk_sockets["d1"] = kiosk
    mgr.remote_sockets["c1"].update({phone, observer})
    session, _ = mgr.start_calibration("c1", "z1", "d1", phone, "single")

    async def _run():
        assert await mgr.abort_zone_calibration("z1", reason="test") is session
        assert await mgr.abort_zone_calibration("z1", reason="test") is None

    asyncio.run(_run())
    expected = {"zone_id": "z1", "session_id": session.session_id, "reason": "test"}
    assert kiosk.sent == [{"type": "CALIBRATION_ABORT", **expected}]
    assert observer.sent == phone.sent == [{"type": "CALIBRATION_CANCELLED", **expected}]

    kiosk.sent.clear()
    observer.sent.clear()
    mgr.start_calibration("c1", "z1", "d1", phone, "single")
    asyncio.run(mgr.abort_zone_calibration("z1", reason="quiet", notify_kiosk=False, notify_remotes=False))
    assert kiosk.sent == [] and observer.sent == []


# ── Critic 3 regressions ──────────────────────────────────────────────────────


def _solo_profile_dict() -> dict:
    return make_profile(mode="single") | {
        "diagnostics": make_profile()["diagnostics"]
        | {key: None for key in DUAL_ONLY}
        | {"tips": []}
    }


def test_profile_optional_diagnostics_single_vs_dual():
    out = RoomCalibrationProfileDto.model_validate(_solo_profile_dict()).model_dump(mode="json")
    assert all(out["diagnostics"][key] is None for key in DUAL_ONLY)
    # A spoofed grade without STI is normalized to null, never derived from None.
    spoofed = _solo_profile_dict()
    spoofed["diagnostics"]["privacy_grade"] = "A+"
    assert RoomCalibrationProfileDto.model_validate(spoofed).diagnostics.privacy_grade is None
    for key in ("leakage_type", "estimated_sti_before", "estimated_sti_after"):
        dual = make_profile(mode="dual")
        dual["diagnostics"][key] = None
        with pytest.raises(ValidationError, match="Mode B"):
            RoomCalibrationProfileDto.model_validate(dual)
    for bad in ("yes", 1):
        p = make_profile()
        p["diagnostics"]["is_bluetooth"] = bad
        with pytest.raises(ValidationError):
            RoomCalibrationProfileDto.model_validate(p)


def test_solo_full_round_trip_result_preview_put(client, api, owner, live):
    remote, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    assert api.issue_key(owner["headers"], plan_tier="solo").status_code == 200
    sid = start(remote, kiosk, zid, "single")
    kiosk.send_json({"type": "CALIBRATION_RESULT", "session_id": sid, "draft_profile": make_profile(mode="single")})
    filtered = recv_type(remote, "CALIBRATION_RESULT")["draft_profile"]
    assert all(filtered["diagnostics"][key] is None for key in DUAL_ONLY)

    remote.send_json({"type": "CALIBRATION_PREVIEW", "zone_id": zid, "session_id": sid, "profile": filtered})
    preview = recv_type(kiosk, "CALIBRATION_PREVIEW")
    assert preview["profile"] == filtered

    res = _put(client, owner, filtered, session_id=sid)
    assert res.status_code == 200, res.text
    assert res.json()["calibration_profile"]["diagnostics"]["privacy_grade"] is None
    assert zid not in ws_manager.calibration_sessions
    assert recv_type(kiosk, "STATE_SYNC")["zone"]["calibration_enabled"] is True


def test_mode_b_play_probe_sent_exactly_once(client, api, owner, live):
    remote, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    sid = start(remote, kiosk, zid, "dual")

    # LEAKAGE_READY before the kiosk reaches room placement is rejected.
    remote.send_json({"type": "CALIBRATION_LEAKAGE_READY", "zone_id": zid, "session_id": sid, "request_id": "early"})
    err = remote.receive_json()
    assert err["code"] == "invalid_stage" and err["request_id"] == "early"

    kiosk.send_json({"type": "CALIBRATION_STATUS", "session_id": sid, "stage": "awaiting_room_placement", "progress": 65})
    assert remote.receive_json()["stage"] == "awaiting_room_placement"
    remote.send_json({"type": "CALIBRATION_LEAKAGE_READY", "zone_id": zid, "session_id": sid})
    assert kiosk.receive_json()["type"] == "CALIBRATION_START_LEAKAGE"
    remote.send_json({"type": "CALIBRATION_LEAKAGE_READY", "zone_id": zid, "session_id": sid})
    assert remote.receive_json()["code"] == "invalid_stage"  # duplicate confirmation

    for progress in (70, 72.4, 74.6, 77, 80):
        kiosk.send_json({"type": "CALIBRATION_STATUS", "session_id": sid, "stage": "measuring_leakage", "progress": progress})
    sync_kiosk(kiosk)
    remote.send_json({"type": "PING"})
    seen = []
    while not seen or seen[-1]["type"] != "PONG":
        seen.append(remote.receive_json())
    assert [m["type"] for m in seen].count("CALIBRATION_PLAY_PROBE") == 1
    assert [m["progress"] for m in seen if m["type"] == "CALIBRATION_STATUS"] == [70, 72, 75, 77, 80]
    assert ws_manager.calibration_sessions[zid].probe_sent is True


def test_other_socket_cannot_hijack_leakage_ready_or_preview(client, api, owner, live):
    """C-H6: a second socket of the same clinic can't inject LEAKAGE_READY/PREVIEW by session_id."""
    initiator, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    sid = start(initiator, kiosk, zid, "dual")
    with client.websocket_connect(f"/ws/remote?token={owner['access_token']}") as other_phone:
        kiosk.send_json({"type": "CALIBRATION_STATUS", "session_id": sid, "stage": "awaiting_room_placement", "progress": 65})
        assert initiator.receive_json()["type"] == "CALIBRATION_STATUS"
        assert other_phone.receive_json()["type"] == "CALIBRATION_STATUS"
        for msg_type, rid in (("CALIBRATION_LEAKAGE_READY", "l"), ("CALIBRATION_PREVIEW", "p"), ("CALIBRATION_RESUME", "r")):
            other_phone.send_json({"type": msg_type, "zone_id": zid, "session_id": sid, "profile": "off", "request_id": rid})
            err = other_phone.receive_json()
            assert err["type"] == "COMMAND_ERROR" and err["code"] == "not_session_owner"
            assert err["status"] == 403 and err["request_id"] == rid and err["session_id"] == sid
        session = ws_manager.get_calibration(zid, sid)
        assert session.remote_ws is not None and session.stage == "awaiting_room_placement"
        sync_kiosk(kiosk, initiator, other_phone)  # nothing reached the kiosk

        # The owner phone still drives the flow and receives the probe.
        initiator.send_json({"type": "CALIBRATION_LEAKAGE_READY", "zone_id": zid, "session_id": sid})
        assert kiosk.receive_json()["type"] == "CALIBRATION_START_LEAKAGE"
        kiosk.send_json({"type": "CALIBRATION_STATUS", "session_id": sid, "stage": "measuring_leakage", "progress": 70})
        assert initiator.receive_json()["type"] == "CALIBRATION_STATUS"
        assert initiator.receive_json()["type"] == "CALIBRATION_PLAY_PROBE"
        assert other_phone.receive_json()["type"] == "CALIBRATION_STATUS"
        ping(other_phone)  # the other phone never got the probe

        # Emergency ABORT stays open to any admin socket of the clinic.
        other_phone.send_json({"type": "CALIBRATION_ABORT", "zone_id": zid, "session_id": sid})
        assert recv_type(kiosk, "CALIBRATION_ABORT")["reason"] == "remote_abort"
        assert recv_type(other_phone, "CALIBRATION_CANCELLED")["reason"] == "remote_abort"
    assert zid not in ws_manager.calibration_sessions


def test_mode_b_optional_reference_capture_relay(client, api, owner, live):
    """C-C2 Step-B1: the owner phone plays a 3 s reference 1 m in front of the kiosk (optional)."""
    initiator, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    sid = start(initiator, kiosk, zid, "dual")

    # Too early: the kiosk is still measuring ambient/sweep.
    initiator.send_json({"type": "CALIBRATION_REFERENCE_READY", "zone_id": zid, "session_id": sid, "request_id": "e"})
    err = initiator.receive_json()
    assert err["type"] == "COMMAND_ERROR" and err["code"] == "invalid_stage" and err["request_id"] == "e"

    with client.websocket_connect(f"/ws/remote?token={owner['access_token']}") as observer:
        _status(kiosk, sid, "awaiting_room_placement", 65)
        assert recv_type(initiator, "CALIBRATION_STATUS")["stage"] == "awaiting_room_placement"
        assert recv_type(observer, "CALIBRATION_STATUS")["stage"] == "awaiting_room_placement"

        # A non-owner socket of the same clinic is rejected and nothing reaches the kiosk.
        observer.send_json({"type": "CALIBRATION_REFERENCE_READY", "zone_id": zid, "session_id": sid, "request_id": "o"})
        err = observer.receive_json()
        assert err["code"] == "not_session_owner" and err["status"] == 403 and err["request_id"] == "o"
        sync_kiosk(kiosk, initiator, observer)

        initiator.send_json({"type": "CALIBRATION_REFERENCE_READY", "zone_id": zid, "session_id": sid, "request_id": "ref"})
        cmd = recv_type(kiosk, "CALIBRATION_START_REFERENCE")
        assert cmd == {"type": "CALIBRATION_START_REFERENCE", "zone_id": zid, "session_id": sid}
        play = recv_type(initiator, "CALIBRATION_PLAY_REFERENCE")
        assert play == {
            "type": "CALIBRATION_PLAY_REFERENCE",
            "zone_id": zid,
            "session_id": sid,
            "duration_ms": 3000,
        }
        ping(observer)  # the observer never got the reference cue
        session = ws_manager.get_calibration(zid, sid)
        assert session.stage == "awaiting_room_placement" and session.probe_sent is False

        # The kiosk reports the reference result without leaving room placement.
        kiosk.send_json(
            {
                "type": "CALIBRATION_STATUS",
                "session_id": sid,
                "stage": "awaiting_room_placement",
                "progress": 65,
                "detail": "reference_ok",
            }
        )
        assert recv_type(initiator, "CALIBRATION_STATUS")["detail"] == "reference_ok"
        assert recv_type(observer, "CALIBRATION_STATUS")["detail"] == "reference_ok"

        # B2 still transitions cleanly and the leakage probe is delivered once to the owner only.
        initiator.send_json({"type": "CALIBRATION_LEAKAGE_READY", "zone_id": zid, "session_id": sid})
        assert recv_type(kiosk, "CALIBRATION_START_LEAKAGE")["session_id"] == sid
        assert ws_manager.get_calibration(zid, sid).stage == "measuring_leakage"
        _status(kiosk, sid, "measuring_leakage", 70)
        assert recv_type(initiator, "CALIBRATION_STATUS")["stage"] == "measuring_leakage"
        assert initiator.receive_json()["type"] == "CALIBRATION_PLAY_PROBE"
        assert recv_type(observer, "CALIBRATION_STATUS")["stage"] == "measuring_leakage"
        ping(observer)

        # Reference is no longer allowed once B2 started.
        initiator.send_json({"type": "CALIBRATION_REFERENCE_READY", "zone_id": zid, "session_id": sid, "request_id": "late"})
        err = initiator.receive_json()
        assert err["code"] == "invalid_stage" and err["request_id"] == "late"

    # Mode A sessions reject the B1 reference step.
    sid_a = start(initiator, kiosk, zid, "single", request_id="r2")
    initiator.send_json({"type": "CALIBRATION_REFERENCE_READY", "zone_id": zid, "session_id": sid_a, "request_id": "a"})
    err = recv_type(initiator, "COMMAND_ERROR")
    assert err["code"] == "invalid_mode" and err["request_id"] == "a" and err["session_id"] == sid_a


def test_mode_b_reference_ready_to_offline_kiosk_cancels_session(client, api, owner, live, monkeypatch):
    remote, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    sid = start(remote, kiosk, zid, "dual")
    _status(kiosk, sid, "awaiting_room_placement", 65)
    assert recv_type(remote, "CALIBRATION_STATUS")["stage"] == "awaiting_room_placement"
    # Simulate the kiosk socket having gone stale for this zone.
    monkeypatch.setattr(ws_manager, "kiosk_live", lambda _device_id: None)
    remote.send_json({"type": "CALIBRATION_REFERENCE_READY", "zone_id": zid, "session_id": sid, "request_id": "x"})
    assert recv_type(remote, "CALIBRATION_CANCELLED")["reason"] == "kiosk_offline"
    err = recv_type(remote, "COMMAND_ERROR")
    assert err["code"] == "kiosk_offline" and err["request_id"] == "x"
    assert ws_manager.get_calibration(zid, sid) is None


def test_sweep_expired_calibrations_announces():
    mgr = ConnectionManager()
    phone, kiosk = _FakeWs(), _FakeWs()
    mgr.kiosk_sockets["d1"] = kiosk
    mgr.remote_sockets["c1"].add(phone)
    session, _ = mgr.start_calibration("c1", "z1", "d1", phone, "single", ttl=5)
    mgr.start_calibration("c1", "z2", "d2", phone, "single", ttl=500)

    assert asyncio.run(mgr.sweep_expired_calibrations(now=time.monotonic() + 1)) == []
    assert asyncio.run(mgr.sweep_expired_calibrations(now=time.monotonic() + 60)) == [session]
    expected = {"zone_id": "z1", "session_id": session.session_id, "reason": "expired"}
    assert kiosk.sent == [{"type": "CALIBRATION_ABORT", **expected}]
    assert phone.sent == [{"type": "CALIBRATION_CANCELLED", **expected}]
    assert list(mgr.calibration_sessions) == ["z2"]


def test_scheduler_loop_sweeps_expired_calibrations(monkeypatch):
    from app.services import scheduler

    calls = []

    async def _sweep(now=None):
        calls.append("sweep")
        return []

    async def _evaluate(now=None):
        calls.append("evaluate")
        raise asyncio.CancelledError

    monkeypatch.setattr(ws_manager, "sweep_expired_calibrations", _sweep)
    monkeypatch.setattr(scheduler, "evaluate_due_schedules", _evaluate)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(scheduler.run_scheduler_loop(0))
    assert calls == ["sweep", "evaluate"]


class _DeadWs(_FakeWs):
    async def send_json(self, payload: dict) -> None:
        raise RuntimeError("socket gone")


def test_failed_send_to_kiosk_cancels_its_calibrations():
    mgr = ConnectionManager()
    phone = _FakeWs()
    mgr.kiosk_sockets["d1"] = _DeadWs()
    mgr.remote_sockets["c1"].add(phone)
    session, _ = mgr.start_calibration("c1", "z1", "d1", phone, "dual")
    other, _ = mgr.start_calibration("c1", "z2", "d2", phone, "single")

    assert asyncio.run(mgr.send_to_kiosk("d1", {"type": "PING"})) is False
    assert "d1" not in mgr.kiosk_sockets and list(mgr.calibration_sessions) == ["z2"]
    assert phone.sent == [
        {"type": "CALIBRATION_CANCELLED", "zone_id": "z1", "session_id": session.session_id, "reason": "kiosk_offline"}
    ]
    assert mgr.calibration_sessions["z2"] is other


def test_toggle_and_save_require_strict_bools(client, api, owner):
    zid, h = owner["zone_id"], owner["headers"]
    assert _put(client, owner, make_profile()).status_code == 200
    for bad in ("yes", 1, "true"):
        res = client.patch(f"{API}/zones/{zid}/calibration/toggle", headers=h, json={"enabled": bad})
        assert res.status_code == 422, bad
        assert _put(client, owner, make_profile(), apply_recommended=bad).status_code == 422
    bt = make_profile()
    bt["diagnostics"]["is_bluetooth"] = "yes"
    assert _put(client, owner, bt).status_code == 422
    assert _put(client, owner, make_profile(), session_id="x" * 129).status_code == 422
    assert _db_zone(api, zid)["enabled"] is True


def test_oversized_rest_body_and_ws_message_rejected_before_parsing(client, api, owner, live, monkeypatch):
    from app import main as main_module

    zid, h = owner["zone_id"], owner["headers"]
    url = f"{API}/zones/{zid}/calibration"
    big = b'{"profile": ' + b" " * 70_000 + b"}"
    calls = []
    real_loads = json.loads

    def _spy(raw, *args, **kwargs):  # only oversized documents matter; JWT/etc. also use json
        if len(raw) > 65_536:
            calls.append(len(raw))
        return real_loads(raw, *args, **kwargs)

    monkeypatch.setattr(json, "loads", _spy)

    res = client.put(url, headers={**h, "Content-Type": "application/json"}, content=big)
    assert res.status_code == 413
    # Chunked upload without Content-Length is capped while streaming.
    res = client.put(url, headers={**h, "Content-Type": "application/json"}, content=iter([big[:40_000], big[40_000:]]))
    assert res.status_code == 413
    assert calls == []
    # Malformed JSON under the cap is still a 422.
    res = client.put(url, headers={**h, "Content-Type": "application/json"}, content=b"{nope")
    assert res.status_code == 422

    remote = live["remote"]
    remote.send_text('{"type": "PING", "pad": "' + "x" * 70_000 + '"}')
    assert remote.receive_json()["code"] == "message_too_large"
    remote.send_bytes(b"x" * (main_module.WS_MAX_MESSAGE_BYTES + 1))
    assert remote.receive_json()["code"] == "message_too_large"
    remote.send_text("{nope")
    assert remote.receive_json()["code"] == "invalid_json"
    ping(remote)
    assert main_module._parse_ws_message({"text": "é" * 40_000}) == (False, "message_too_large")


def test_result_mode_mismatch_rejected_and_cancelled(client, api, owner, live):
    remote, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    sid = start(remote, kiosk, zid, "single")
    kiosk.send_json({"type": "CALIBRATION_RESULT", "session_id": sid, "draft_profile": make_profile(mode="dual")})
    expected = {"zone_id": zid, "session_id": sid, "reason": "invalid_profile"}
    assert kiosk.receive_json() == {"type": "CALIBRATION_ABORT", **expected}
    assert remote.receive_json() == {"type": "CALIBRATION_CANCELLED", **expected}
    assert zid not in ws_manager.calibration_sessions


def test_put_with_other_session_id_aborts_active_session(client, api, owner, live):
    remote, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    sid = start(remote, kiosk, zid, "single")
    res = _put(client, owner, make_profile(mode="single"), session_id="someone-elses-session")
    assert res.status_code == 200, res.text
    expected = {"zone_id": zid, "session_id": sid, "reason": "applied"}
    assert kiosk.receive_json() == {"type": "CALIBRATION_ABORT", **expected}
    assert kiosk.receive_json()["type"] == "STATE_SYNC"
    assert remote.receive_json() == {"type": "CALIBRATION_CANCELLED", **expected}
    assert remote.receive_json()["type"] == "STATE_SYNC"
    assert zid not in ws_manager.calibration_sessions

    # DELETE also aborts a live session.
    sid2 = start(remote, kiosk, zid, "single", request_id="r2")
    assert client.delete(f"{API}/zones/{zid}/calibration", headers=owner["headers"]).status_code == 200
    expected = {"zone_id": zid, "session_id": sid2, "reason": "calibration_deleted"}
    assert kiosk.receive_json() == {"type": "CALIBRATION_ABORT", **expected}
    assert remote.receive_json() == {"type": "CALIBRATION_CANCELLED", **expected}
    assert zid not in ws_manager.calibration_sessions


def test_preview_to_offline_kiosk_cancels_session(client, api, owner, live):
    remote, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    sid = start(remote, kiosk, zid, "single")
    device_id = ws_manager.calibration_sessions[zid].device_id
    ws_manager.kiosk_sockets.pop(device_id)  # kiosk vanished without a close frame yet
    remote.send_json({"type": "CALIBRATION_PREVIEW", "zone_id": zid, "session_id": sid, "profile": "off", "request_id": "p"})
    assert remote.receive_json() == {"type": "CALIBRATION_CANCELLED", "zone_id": zid, "session_id": sid, "reason": "kiosk_offline"}
    err = remote.receive_json()
    assert err["code"] == "kiosk_offline" and err["request_id"] == "p"
    assert zid not in ws_manager.calibration_sessions


# ── Track C: owner binding, grace, phases, rate limit, PUT/rollback integrity ─


def _status(kiosk, sid: str, stage: str, progress: int) -> None:
    kiosk.send_json({"type": "CALIBRATION_STATUS", "session_id": sid, "stage": stage, "progress": progress})


def test_mode_b_owner_reconnects_within_grace_and_resumes(client, api, owner, live):
    """C-C5: the owner phone drops during room placement and resumes on a new socket."""
    observer, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    with client.websocket_connect(f"/ws/remote?token={owner['access_token']}") as first_phone:
        sid = start(first_phone, kiosk, zid, "dual")
        _status(kiosk, sid, "awaiting_room_placement", 65)
        assert recv_type(first_phone, "CALIBRATION_STATUS")["stage"] == "awaiting_room_placement"
        assert recv_type(observer, "CALIBRATION_STATUS")["stage"] == "awaiting_room_placement"
    wait_for(lambda: ws_manager.calibration_sessions[zid].in_remote_grace)
    session = ws_manager.calibration_sessions[zid]
    assert session.expires_at <= session.remote_disconnected_at + 15.0 + 1e-6
    sync_kiosk(kiosk, observer)  # no ABORT to the kiosk, no CANCELLED to remotes

    with client.websocket_connect(f"/ws/remote?token={owner['access_token']}") as room_phone:
        room_phone.send_json({"type": "CALIBRATION_RESUME", "zone_id": zid, "session_id": sid, "request_id": "res"})
        resumed = room_phone.receive_json()
        assert resumed == {
            "type": "CALIBRATION_RESUMED",
            "request_id": "res",
            "zone_id": zid,
            "session_id": sid,
            "mode": "dual",
            "stage": "awaiting_room_placement",
            "phase": "measuring",
        }
        assert session.remote_ws is not None and not session.in_remote_grace
        assert session.grace_task is None and session.expire_reason == "expired"

        room_phone.send_json({"type": "CALIBRATION_LEAKAGE_READY", "zone_id": zid, "session_id": sid})
        assert kiosk.receive_json() == {"type": "CALIBRATION_START_LEAKAGE", "zone_id": zid, "session_id": sid}
        _status(kiosk, sid, "measuring_leakage", 70)
        assert room_phone.receive_json()["type"] == "CALIBRATION_STATUS"
        assert room_phone.receive_json()["type"] == "CALIBRATION_PLAY_PROBE"
        assert recv_type(observer, "CALIBRATION_STATUS")["stage"] == "measuring_leakage"
        ping(observer)  # observer never got the probe
    # Leaving during measuring_leakage → grace again (not an immediate cancel).
    wait_for(lambda: ws_manager.calibration_sessions[zid].in_remote_grace)


def test_mode_b_leakage_ready_after_reconnect_adopts_and_late_probe(client, api, owner, live, monkeypatch):
    """Grace recovery via LEAKAGE_READY; a probe due while the phone was away is sent on resume."""
    observer, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    with client.websocket_connect(f"/ws/remote?token={owner['access_token']}") as first_phone:
        sid = start(first_phone, kiosk, zid, "dual")
        _status(kiosk, sid, "awaiting_room_placement", 65)
        recv_type(first_phone, "CALIBRATION_STATUS")
        recv_type(observer, "CALIBRATION_STATUS")
    wait_for(lambda: ws_manager.calibration_sessions[zid].in_remote_grace)

    with client.websocket_connect(f"/ws/remote?token={owner['access_token']}") as room_phone:
        room_phone.send_json({"type": "CALIBRATION_LEAKAGE_READY", "zone_id": zid, "session_id": sid})
        assert kiosk.receive_json()["type"] == "CALIBRATION_START_LEAKAGE"
        assert not ws_manager.calibration_sessions[zid].in_remote_grace
    wait_for(lambda: ws_manager.calibration_sessions[zid].in_remote_grace)

    # The kiosk starts the leakage round while the phone is away: no probe yet.
    _status(kiosk, sid, "measuring_leakage", 72)
    assert recv_type(observer, "CALIBRATION_STATUS")["stage"] == "measuring_leakage"
    assert ws_manager.calibration_sessions[zid].probe_sent is False
    with client.websocket_connect(f"/ws/remote?token={owner['access_token']}") as back:
        back.send_json({"type": "CALIBRATION_RESUME", "zone_id": zid, "session_id": sid})
        assert back.receive_json()["type"] == "CALIBRATION_RESUMED"
        assert back.receive_json()["type"] == "CALIBRATION_PLAY_PROBE"
        assert ws_manager.calibration_sessions[zid].probe_sent is True
        ping(observer)


def test_mode_b_grace_expiry_cancels_with_remote_disconnected(client, api, owner, live, monkeypatch):
    observer, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    monkeypatch.setattr(ws_manager, "remote_grace_seconds", 0.2)
    with client.websocket_connect(f"/ws/remote?token={owner['access_token']}") as first_phone:
        sid = start(first_phone, kiosk, zid, "dual")
        _status(kiosk, sid, "awaiting_room_placement", 65)
        recv_type(first_phone, "CALIBRATION_STATUS")
        recv_type(observer, "CALIBRATION_STATUS")
    # The grace timer fires without any further traffic.
    expected = {"zone_id": zid, "session_id": sid, "reason": "remote_disconnected"}
    assert kiosk.receive_json() == {"type": "CALIBRATION_ABORT", **expected}
    assert recv_type(observer, "CALIBRATION_CANCELLED") == {"type": "CALIBRATION_CANCELLED", **expected}
    assert zid not in ws_manager.calibration_sessions

    # Too late: resuming the dead session fails.
    with client.websocket_connect(f"/ws/remote?token={owner['access_token']}") as late:
        late.send_json({"type": "CALIBRATION_RESUME", "zone_id": zid, "session_id": sid})
        assert late.receive_json()["code"] == "session_not_found"


def test_mode_b_disconnect_outside_grace_stages_cancels_immediately(client, api, owner, live):
    observer, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    with client.websocket_connect(f"/ws/remote?token={owner['access_token']}") as first_phone:
        sid = start(first_phone, kiosk, zid, "dual")
        _status(kiosk, sid, "measuring_sweep", 40)
        recv_type(first_phone, "CALIBRATION_STATUS")
        recv_type(observer, "CALIBRATION_STATUS")
    assert kiosk.receive_json() == {
        "type": "CALIBRATION_ABORT",
        "zone_id": zid,
        "session_id": sid,
        "reason": "remote_disconnected",
    }
    assert recv_type(observer, "CALIBRATION_CANCELLED")["reason"] == "remote_disconnected"
    assert zid not in ws_manager.calibration_sessions


def test_result_switches_to_tuning_phase_with_10_minute_ttl_and_measuring_cap(client, api, owner, live):
    from app.ws.manager import CALIBRATION_MEASURING_TTL_SECONDS, CALIBRATION_TUNING_TTL_SECONDS

    remote, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    sid = start(remote, kiosk, zid, "single")
    session = ws_manager.calibration_sessions[zid]
    assert session.phase == "measuring" and session.draft_hash is None and session.owner_user_id == owner["user_id"]
    assert session.expires_at <= session.started_at + CALIBRATION_MEASURING_TTL_SECONDS

    # Measuring hard cap: progress can't slide the lease past start + 180 s.
    session.started_at = time.monotonic() - 170
    _status(kiosk, sid, "measuring_sweep", 30)
    recv_type(remote, "CALIBRATION_STATUS")
    assert session.expires_at <= session.started_at + CALIBRATION_MEASURING_TTL_SECONDS + 1e-6
    assert session.expires_at < time.monotonic() + 11

    kiosk.send_json({"type": "CALIBRATION_RESULT", "session_id": sid, "draft_profile": make_profile(mode="single")})
    result = recv_type(remote, "CALIBRATION_RESULT")
    from app.api.serializers import calibration_profile_hash

    assert session.phase == "tuning"
    assert session.draft_hash == calibration_profile_hash(result["draft_profile"])
    assert session.expires_at > time.monotonic() + CALIBRATION_TUNING_TTL_SECONDS - 5
    # Tuning previews keep sliding the 10-minute lease (no 180 s cap any more).
    remote.send_json({"type": "CALIBRATION_PREVIEW", "zone_id": zid, "session_id": sid, "profile": "bypass"})
    assert kiosk.receive_json()["type"] == "CALIBRATION_PREVIEW"
    assert session.expires_at > time.monotonic() + CALIBRATION_TUNING_TTL_SECONDS - 5


def test_calibration_start_rate_limited_per_zone(client, api, owner, live):
    remote, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    sids = [start(remote, kiosk, zid, request_id=f"r{i}") for i in range(3)]
    remote.send_json({"type": "CALIBRATION_START", "zone_id": zid, "mode": "single", "request_id": "r4"})
    err = recv_type(remote, "COMMAND_ERROR")
    assert err["code"] == "rate_limited" and err["request_id"] == "r4" and err["zone_id"] == zid
    assert err["retry_after"] > 0
    assert ws_manager.calibration_sessions[zid].session_id == sids[-1]  # live session untouched
    sync_kiosk(kiosk, remote)  # no ABORT/START reached the kiosk

    # Clearing the limiter (as ws_manager.reset() does between tests) re-allows starts.
    ws_manager.calibration_start_limiter.reset()
    assert start(remote, kiosk, zid, request_id="again") != sids[-1]


def test_put_rejects_mode_forgery_and_uncommitted_session(client, api, owner, live):
    remote, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    sid = start(remote, kiosk, zid, "dual")
    # No validated CALIBRATION_RESULT yet → nothing to commit for this session.
    assert _put(client, owner, make_profile(mode="dual"), session_id=sid).status_code == 409
    kiosk.send_json({"type": "CALIBRATION_RESULT", "session_id": sid, "draft_profile": make_profile(mode="dual")})
    draft = recv_type(remote, "CALIBRATION_RESULT")["draft_profile"]

    forged = make_profile(mode="single")
    res = _put(client, owner, forged, session_id=sid)
    assert res.status_code == 400
    assert _db_zone(api, zid)["profile"] is None
    assert ws_manager.get_calibration(zid, sid) is not None  # the session survives a bad commit

    res = _put(client, owner, draft, session_id=sid)
    assert res.status_code == 200, res.text
    assert _db_zone(api, zid)["profile"]["mode"] == "dual"
    assert zid not in ws_manager.calibration_sessions


def test_put_identical_profile_preserves_backup(client, api, owner):
    zid, h = owner["zone_id"], owner["headers"]
    first = make_profile(mode="dual")
    second = make_profile(mode="single")
    assert _put(client, owner, first).status_code == 200
    assert _put(client, owner, second).status_code == 200
    db = _db_zone(api, zid)
    assert db["profile"]["mode"] == "single" and db["backup"]["mode"] == "dual"

    # Double-tap / retry with the same profile (even key-reordered, bands shuffled) keeps the backup.
    retry = json.loads(json.dumps(second))
    retry["eq_bands"].reverse()
    retry = dict(reversed(list(retry.items())))
    for body in (second, retry):
        res = _put(client, owner, body, apply_recommended=True)
        assert res.status_code == 200 and res.json()["has_calibration_backup"] is True
        db = _db_zone(api, zid)
        assert db["profile"]["mode"] == "single" and db["backup"]["mode"] == "dual"

    # Rollback still restores the real previous profile — once.
    res = client.post(f"{API}/zones/{zid}/calibration/rollback", headers=h)
    assert res.status_code == 200 and res.json()["calibration_profile"]["mode"] == "dual"
    assert client.post(f"{API}/zones/{zid}/calibration/rollback", headers=h).status_code == 409


def test_manager_grace_adopt_and_detach_unit():
    mgr = ConnectionManager()
    phone, phone2, kiosk = _FakeWs(), _FakeWs(), _FakeWs()
    mgr.kiosk_sockets["d1"] = kiosk
    mgr.remote_sockets["c1"].add(phone2)
    dual, _ = mgr.start_calibration("c1", "z1", "d1", phone, "dual", owner_user_id="u1")
    single, _ = mgr.start_calibration("c1", "z2", "d2", phone, "single", owner_user_id="u1")
    dual.stage = "awaiting_room_placement"

    now = time.monotonic()
    cancelled, graced = mgr.detach_remote(phone, now=now)
    assert cancelled == [single] and graced == [dual]
    assert dual.in_remote_grace and dual.expires_at <= now + mgr.remote_grace_seconds
    # Progress during grace can't extend the lease beyond the grace deadline.
    assert mgr.touch_calibration("z1", dual.session_id)
    assert dual.expires_at <= now + mgr.remote_grace_seconds

    mgr.adopt_remote(dual, phone2)
    assert dual.remote_ws is phone2 and not dual.in_remote_grace and dual.expires_at > now + 60

    mgr.detach_remote(phone2, now=now)
    assert asyncio.run(mgr.sweep_expired_calibrations(now=now + mgr.remote_grace_seconds + 0.01)) == [dual]
    expected = {"zone_id": "z1", "session_id": dual.session_id, "reason": "remote_disconnected"}
    assert kiosk.sent == [{"type": "CALIBRATION_ABORT", **expected}]

    # Rate limiter + reset.
    assert [mgr.allow_calibration_start("z9", now=now)[0] for _ in range(4)] == [True, True, True, False]
    assert mgr.allow_calibration_start("z8", now=now)[0] is True
    assert mgr.allow_calibration_start("z9", now=now + mgr.calibration_start_window + 1)[0] is True
    mgr.remote_grace_seconds = 0.1
    mgr.reset()
    assert mgr.remote_grace_seconds == 15.0
    assert [mgr.allow_calibration_start("z9")[0] for _ in range(3)] == [True, True, True]


def test_put_rejects_tampered_measurement_diagnostics_and_allows_tuning(client, api, owner, live):
    remote, kiosk, zid = live["remote"], live["kiosk"], owner["zone_id"]
    sid = start(remote, kiosk, zid, "dual")
    draft = make_profile(mode="dual")
    kiosk.send_json({"type": "CALIBRATION_RESULT", "session_id": sid, "draft_profile": draft})
    validated = recv_type(remote, "CALIBRATION_RESULT")["draft_profile"]

    # Tampering immutable measured diagnostics (e.g. speaker_class / room_rt60_sec) → 409.
    tampered = json.loads(json.dumps(validated))
    tampered["diagnostics"]["room_rt60_sec"] = 0.1
    assert _put(client, owner, tampered, session_id=sid).status_code == 409

    # Non-ASCII session_id does not raise 500 TypeError.
    assert _put(client, owner, validated, session_id="세션-비ASCII").status_code == 200

    # Valid PreferenceTuner adjustments (masking_level / preference_axes / sti_after) still pass.
    sid2 = start(remote, kiosk, zid, "dual", request_id="t2")
    kiosk.send_json({"type": "CALIBRATION_RESULT", "session_id": sid2, "draft_profile": draft})
    validated2 = recv_type(remote, "CALIBRATION_RESULT")["draft_profile"]
    tuned = json.loads(json.dumps(validated2))
    tuned["preference_axes"]["masking"] = -0.55
    tuned["recommended"]["masking_level"] = 68
    tuned["diagnostics"]["estimated_sti_after"] = 0.21
    assert _put(client, owner, tuned, session_id=sid2).status_code == 200

    # Malformed unhashable HEARTBEAT fields never crash the kiosk socket.
    kiosk.send_json({"type": "HEARTBEAT", "audio_state": ["running"], "sensor_mode": {"bad": 1}, "fallback_reason": "ok\n"})
    assert recv_type(kiosk, "HEARTBEAT_ACK")["type"] == "HEARTBEAT_ACK"

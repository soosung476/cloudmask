import pytest
from starlette.websockets import WebSocketDisconnect

from app.core.security import create_refresh_token
from conftest import assert_ws_rejected

API = "/api/v1"


@pytest.fixture
def owner(api):
    o = api.signup()
    o["zone_id"] = api.first_zone_id(o["headers"])
    return o


def test_pairing_live_command_ack_and_state_sync(client, api, owner):
    reg = api.register_kiosk()
    with client.websocket_connect(f"/ws/kiosk?token={reg['device_token']}") as kiosk:
        with client.websocket_connect(f"/ws/remote?token={owner['access_token']}") as remote:
            assert api.pair(owner["headers"], reg["pairing_code"], owner["zone_id"]).status_code == 200
            paired = kiosk.receive_json()
            assert paired["type"] == "PAIRING_COMPLETED"
            assert paired["zone"]["id"] == owner["zone_id"]
            status = remote.receive_json()
            assert status["type"] == "DEVICE_STATUS"
            assert status["online"] is True and status["paired"] is True
            assert status["audio_state"] == "unknown"

            remote.send_json(
                {
                    "type": "COMMAND_UPDATE_ZONE",
                    "zone_id": owner["zone_id"],
                    "patch": {"space_mode": "canyon", "masking_level": 82, "theme_override": "dark"},
                    "request_id": "req-1",
                }
            )
            sync = kiosk.receive_json()
            assert sync["type"] == "STATE_SYNC"
            assert sync["zone"]["space_mode"] == "canyon"
            assert sync["zone"]["masking_level"] == 82
            assert remote.receive_json()["type"] == "STATE_SYNC"
            ack = remote.receive_json()
            assert ack["type"] == "COMMAND_ACK"
            assert ack["request_id"] == "req-1"
            assert ack["zone_id"] == owner["zone_id"]
            assert ack["zone"]["theme_override"] == "dark"

    boot = client.get(f"{API}/kiosks/me/bootstrap", headers={"X-Device-Token": reg["device_token"]}).json()
    assert boot["zone"]["space_mode"] == "canyon"


def test_invalid_commands_return_errors_without_dropping_socket(client, api, owner):
    with client.websocket_connect(f"/ws/remote?token={owner['access_token']}") as remote:
        remote.send_json(
            {"type": "COMMAND_UPDATE_ZONE", "zone_id": owner["zone_id"], "patch": {"masking_level": 500}, "request_id": 7}
        )
        err = remote.receive_json()
        assert err["type"] == "COMMAND_ERROR"
        assert err["code"] == "validation_error"
        assert err["request_id"] == 7
        assert err["zone_id"] == owner["zone_id"]
        assert "masking_level" in err["detail"]

        remote.send_json({"type": "COMMAND_UPDATE_ZONE", "zone_id": owner["zone_id"], "patch": {"space_mode": "lava"}})
        assert remote.receive_json()["code"] == "validation_error"

        remote.send_json({"type": "COMMAND_UPDATE_ZONE", "zone_id": owner["zone_id"], "patch": "nope"})
        assert remote.receive_json()["code"] == "invalid_patch"

        remote.send_json({"type": "COMMAND_UPDATE_ZONE", "patch": {}})
        assert remote.receive_json()["code"] == "invalid_zone_id"

        remote.send_text("{not json")
        assert remote.receive_json()["code"] == "invalid_json"

        remote.send_text("[1, 2, 3]")
        assert remote.receive_json()["code"] == "invalid_message"

        # Null for a NOT NULL column must be ignored, not crash / corrupt the DB.
        remote.send_json(
            {"type": "COMMAND_UPDATE_ZONE", "zone_id": owner["zone_id"], "patch": {"masking_level": None, "piano_density": 12}}
        )
        assert remote.receive_json()["type"] == "STATE_SYNC"
        ack = remote.receive_json()
        assert ack["type"] == "COMMAND_ACK"
        assert ack["zone"]["masking_level"] == 65
        assert ack["zone"]["piano_density"] == 12

    zone = api.zones(owner["headers"])[0]
    assert zone["masking_level"] == 65 and zone["piano_density"] == 12


def test_ws_fft_gated_by_effective_tier(client, api, owner):
    assert api.issue_key(owner["headers"], plan_tier="solo").status_code == 200
    with client.websocket_connect(f"/ws/remote?token={owner['access_token']}") as remote:
        remote.send_json(
            {"type": "COMMAND_UPDATE_ZONE", "zone_id": owner["zone_id"], "patch": {"fft_enabled": True}, "request_id": "f"}
        )
        err = remote.receive_json()
        assert err["type"] == "COMMAND_ERROR"
        assert err["code"] == "plan_forbidden"
    assert api.zones(owner["headers"])[0]["fft_enabled"] is False


def test_heartbeat_ack_and_audio_state_tracking(client, api, owner):
    reg = api.paired_kiosk(owner["headers"], owner["zone_id"])
    with client.websocket_connect(f"/ws/remote?token={owner['access_token']}") as remote:
        with client.websocket_connect(f"/ws/kiosk?token={reg['device_token']}") as kiosk:
            assert kiosk.receive_json()["type"] == "STATE_SYNC"
            online = remote.receive_json()
            assert online["type"] == "DEVICE_STATUS" and online["online"] is True

            kiosk.send_json({"type": "HEARTBEAT", "is_playing": True, "audio_state": "locked", "fft_active": True})
            ack = kiosk.receive_json()
            assert ack["type"] == "HEARTBEAT_ACK"
            assert "T" in ack["server_time"]
            status = remote.receive_json()
            assert status["type"] == "DEVICE_STATUS"
            assert status["audio_state"] == "locked"
            assert status["fft_active"] is True
            assert status["is_playing"] is True

            zone = api.zones(owner["headers"])[0]
            assert zone["device_online"] is True
            assert zone["kiosk_audio_state"] == "locked"
            assert zone["kiosk_fft_active"] is True

            # Unknown audio_state values are ignored; previous state kept.
            kiosk.send_json({"type": "HEARTBEAT", "audio_state": "exploded"})
            assert kiosk.receive_json()["type"] == "HEARTBEAT_ACK"
            assert remote.receive_json()["audio_state"] == "locked"

            kiosk.send_json({"type": "HEARTBEAT", "audio_state": "running", "fft_active": False})
            assert kiosk.receive_json()["type"] == "HEARTBEAT_ACK"
            assert remote.receive_json()["audio_state"] == "running"

            kiosk.send_text("garbage")  # ignored, socket survives
            kiosk.send_json({"type": "HEARTBEAT"})
            assert kiosk.receive_json()["type"] == "HEARTBEAT_ACK"
            remote.receive_json()

        offline = remote.receive_json()
        assert offline["type"] == "DEVICE_STATUS"
        assert offline["online"] is False and offline["paired"] is True
        assert offline["audio_state"] == "unknown"

    zone = api.zones(owner["headers"])[0]
    assert zone["kiosk_audio_state"] == "unknown"


def test_unpair_disconnects_kiosk_immediately(client, api, owner):
    reg = api.paired_kiosk(owner["headers"], owner["zone_id"])
    with client.websocket_connect(f"/ws/remote?token={owner['access_token']}") as remote:
        with client.websocket_connect(f"/ws/kiosk?token={reg['device_token']}") as kiosk:
            assert kiosk.receive_json()["type"] == "STATE_SYNC"
            assert remote.receive_json()["online"] is True

            res = client.post(f"{API}/kiosks/{owner['zone_id']}/unpair", headers=owner["headers"])
            assert res.status_code == 200
            assert res.json()["paired"] is False
            assert res.json()["device_online"] is False

            assert kiosk.receive_json()["type"] == "UNPAIRED"
            with pytest.raises(WebSocketDisconnect) as exc:
                kiosk.receive_json()
            assert exc.value.code == 4401

            status = remote.receive_json()
            assert status == {
                "type": "DEVICE_STATUS",
                "zone_id": owner["zone_id"],
                "paired": False,
                "online": False,
                "is_playing": False,
                "audio_state": "unknown",
                "fft_active": False,
            }
        # No spurious "paired: True, online: False" after the kiosk handler exits.
        remote.send_json({"type": "PING"})
        assert remote.receive_json()["type"] == "PONG"

    zone = api.zones(owner["headers"])[0]
    assert zone["paired"] is False and zone["device_online"] is False

    # Revoked token can no longer connect (accepted, then closed with a real 4401 frame)
    assert_ws_rejected(client, f"/ws/kiosk?token={reg['device_token']}")


def test_kiosk_reconnect_replaces_old_socket(client, api, owner):
    reg = api.paired_kiosk(owner["headers"], owner["zone_id"])
    with client.websocket_connect(f"/ws/kiosk?token={reg['device_token']}") as first:
        assert first.receive_json()["type"] == "STATE_SYNC"
        with client.websocket_connect(f"/ws/kiosk?token={reg['device_token']}") as second:
            assert second.receive_json()["type"] == "STATE_SYNC"
            with pytest.raises(WebSocketDisconnect) as exc:
                first.receive_json()
            assert exc.value.code == 4409
            second.send_json({"type": "HEARTBEAT", "audio_state": "running"})
            assert second.receive_json()["type"] == "HEARTBEAT_ACK"
            assert api.zones(owner["headers"])[0]["kiosk_audio_state"] == "running"


def test_disconnect_status_tracks_pairing_made_after_connect(client, api, owner):
    reg = api.register_kiosk()
    with client.websocket_connect(f"/ws/remote?token={owner['access_token']}") as remote:
        with client.websocket_connect(f"/ws/kiosk?token={reg['device_token']}") as kiosk:
            assert api.pair(owner["headers"], reg["pairing_code"], owner["zone_id"]).status_code == 200
            assert kiosk.receive_json()["type"] == "PAIRING_COMPLETED"
            assert remote.receive_json()["online"] is True
        offline = remote.receive_json()
        assert offline["type"] == "DEVICE_STATUS"
        assert offline["zone_id"] == owner["zone_id"]
        assert offline["online"] is False and offline["paired"] is True


def test_remote_ws_auth(client, api, owner):
    for bad in ("garbage", create_refresh_token(owner["user_id"], owner["clinic_id"])):
        assert_ws_rejected(client, f"/ws/remote?token={bad}")


def test_ws_unknown_kiosk_token_accept_then_close_4401(client):
    # Accept-then-close: browsers only see 4401 if the upgrade completed first (else HTTP 403 → 1006).
    with client.websocket_connect("/ws/kiosk?token=not-a-real-device-token") as ws:
        message = ws.receive()
    assert message["type"] == "websocket.close"
    assert message["code"] == 4401


def test_zone_update_rest_broadcasts_to_kiosk(client, api, owner):
    reg = api.paired_kiosk(owner["headers"], owner["zone_id"])
    with client.websocket_connect(f"/ws/kiosk?token={reg['device_token']}") as kiosk:
        assert kiosk.receive_json()["type"] == "STATE_SYNC"
        res = client.patch(f"{API}/zones/{owner['zone_id']}", headers=owner["headers"], json={"master_volume": 33})
        assert res.status_code == 200
        sync = kiosk.receive_json()
        assert sync["type"] == "STATE_SYNC" and sync["zone"]["master_volume"] == 33

        # Schedule changes are pushed too
        created = client.post(
            f"{API}/zones/{owner['zone_id']}/schedules", headers=owner["headers"], json={"start_time": "18:30"}
        )
        assert created.status_code == 201
        sync = kiosk.receive_json()
        assert any(s["start_time"] == "18:30" for s in sync["schedules"])


# ── P-H5: one-time ws-ticket ──────────────────────────────────────────────────


def test_ws_ticket_is_single_use_and_token_still_supported(client, api, owner):
    assert client.post(f"{API}/auth/ws-ticket").status_code == 401
    res = client.post(f"{API}/auth/ws-ticket", headers=owner["headers"])
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["expires_in"] == 30 and len(body["ticket"]) >= 32
    assert owner["access_token"] not in body["ticket"]

    with client.websocket_connect(f"/ws/remote?ticket={body['ticket']}") as remote:
        remote.send_json({"type": "PING"})
        assert remote.receive_json()["type"] == "PONG"
    # Consumed: replaying the same ticket is rejected.
    assert_ws_rejected(client, f"/ws/remote?ticket={body['ticket']}")
    assert_ws_rejected(client, "/ws/remote?ticket=forged-ticket")
    assert_ws_rejected(client, "/ws/remote")

    # Expired tickets are rejected too.
    from app.ws.manager import ws_manager

    stale = client.post(f"{API}/auth/ws-ticket", headers=owner["headers"]).json()["ticket"]
    user_id, clinic_id, _ = ws_manager.ws_tickets[stale]
    ws_manager.ws_tickets[stale] = (user_id, clinic_id, 0.0)
    assert_ws_rejected(client, f"/ws/remote?ticket={stale}")

    # Legacy ?token= keeps working (backwards compatible).
    with client.websocket_connect(f"/ws/remote?token={owner['access_token']}") as remote:
        remote.send_json({"type": "PING"})
        assert remote.receive_json()["type"] == "PONG"


def test_ws_ticket_cannot_cross_clinics(client, api, owner):
    from app.ws.manager import ws_manager

    other = api.signup()
    ticket = client.post(f"{API}/auth/ws-ticket", headers=owner["headers"]).json()["ticket"]
    _, clinic_id, expiry = ws_manager.ws_tickets[ticket]
    # A ticket bound to (user, clinic) the user doesn't own is refused at ownership check.
    ws_manager.ws_tickets[ticket] = (other["user_id"], clinic_id, expiry)
    assert_ws_rejected(client, f"/ws/remote?ticket={ticket}")


def test_ws_ticket_per_user_rate_limit(client, api, owner, monkeypatch):
    from app.api.v1 import routes

    monkeypatch.setattr(routes, "WS_TICKET_RATE_LIMIT", 3)
    for _ in range(3):
        assert client.post(f"{API}/auth/ws-ticket", headers=owner["headers"]).status_code == 200
    res = client.post(f"{API}/auth/ws-ticket", headers=owner["headers"])
    assert res.status_code == 429
    assert int(res.headers["Retry-After"]) >= 1

    # Bucket is per user: another clinic's owner is unaffected.
    other = api.signup()
    assert client.post(f"{API}/auth/ws-ticket", headers=other["headers"]).status_code == 200


def test_ws_ticket_rate_limit_respects_disabled_flag(client, owner, monkeypatch, override_settings):
    from app.api.v1 import routes

    monkeypatch.setattr(routes, "WS_TICKET_RATE_LIMIT", 1)
    override_settings(rate_limit_enabled=False)
    for _ in range(3):
        assert client.post(f"{API}/auth/ws-ticket", headers=owner["headers"]).status_code == 200


# ── P-H4: per-clinic pairing rate limit ───────────────────────────────────────


def test_pair_rate_limited_per_clinic_across_rotating_ips(client, api, owner, override_settings):
    override_settings(trust_proxy_headers=True, rate_limit_pair=3)

    def pair_from(ip: str, headers: dict, zone_id: str):
        return client.post(
            f"{API}/kiosks/pair",
            headers={**headers, "X-Forwarded-For": ip},
            json={"pairing_code": "000000", "zone_id": zone_id},
        )

    # Each attempt uses a fresh source IP, so only the per-clinic bucket can trip.
    for i in range(3):
        assert pair_from(f"10.0.0.{i + 1}", owner["headers"], owner["zone_id"]).status_code == 404
    assert pair_from("10.0.0.99", owner["headers"], owner["zone_id"]).status_code == 429

    # Another clinic keeps its own budget.
    other = api.signup()
    other_zone = api.first_zone_id(other["headers"])
    assert pair_from("10.0.1.1", other["headers"], other_zone).status_code == 404


def test_pair_per_clinic_rate_limit_respects_disabled_flag(client, owner, override_settings):
    override_settings(trust_proxy_headers=True, rate_limit_pair=1, rate_limit_enabled=False)
    for i in range(3):
        res = client.post(
            f"{API}/kiosks/pair",
            headers={**owner["headers"], "X-Forwarded-For": f"10.0.2.{i + 1}"},
            json={"pairing_code": "000000", "zone_id": owner["zone_id"]},
        )
        assert res.status_code == 404


# ── V-M1: HEARTBEAT sensor_mode relay ─────────────────────────────────────────


def test_heartbeat_sensor_mode_relayed_to_device_status(client, api, owner):
    reg = api.paired_kiosk(owner["headers"], owner["zone_id"])
    with client.websocket_connect(f"/ws/remote?token={owner['access_token']}") as remote:
        with client.websocket_connect(f"/ws/kiosk?token={reg['device_token']}") as kiosk:
            assert kiosk.receive_json()["type"] == "STATE_SYNC"
            first = remote.receive_json()
            assert first["type"] == "DEVICE_STATUS" and "sensor_mode" not in first

            kiosk.send_json(
                {"type": "HEARTBEAT", "sensor_mode": "fft-fallback", "fallback_reason": "vad_model_load_failed"}
            )
            assert kiosk.receive_json()["type"] == "HEARTBEAT_ACK"
            status = remote.receive_json()
            assert status["type"] == "DEVICE_STATUS"
            assert status["sensor_mode"] == "fft-fallback" and status["fallback_reason"] == "vad_model_load_failed"

            # Unknown modes are ignored (last good value kept); unsafe reasons are dropped.
            kiosk.send_json({"type": "HEARTBEAT", "sensor_mode": "spy", "fallback_reason": "x"})
            assert kiosk.receive_json()["type"] == "HEARTBEAT_ACK"
            status = remote.receive_json()
            assert status["sensor_mode"] == "fft-fallback" and status["fallback_reason"] == "vad_model_load_failed"
            kiosk.send_json({"type": "HEARTBEAT", "sensor_mode": "ai-degraded", "fallback_reason": "<script>" * 20})
            assert kiosk.receive_json()["type"] == "HEARTBEAT_ACK"
            status = remote.receive_json()
            assert status["sensor_mode"] == "ai-degraded" and status["fallback_reason"] is None

            # A healthy report clears the previous reason.
            kiosk.send_json({"type": "HEARTBEAT", "sensor_mode": "ai"})
            assert kiosk.receive_json()["type"] == "HEARTBEAT_ACK"
            status = remote.receive_json()
            assert status["sensor_mode"] == "ai" and status["fallback_reason"] is None

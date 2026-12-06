"""Multi-tenant isolation: one clinic must never read or mutate another clinic's resources."""

import pytest

from app.core.security import create_access_token
from conftest import assert_ws_rejected

API = "/api/v1"


@pytest.fixture
def two_clinics(api):
    a = api.signup(email="a@clinic.kr", clinic_name="A 의원")
    b = api.signup(email="b@clinic.kr", clinic_name="B 의원")
    a_zone = api.first_zone_id(a["headers"])
    a_sched = api.client.get(f"{API}/zones/{a_zone}/schedules", headers=a["headers"]).json()[0]["id"]
    b_zone = api.first_zone_id(b["headers"])
    return a, b, a_zone, a_sched, b_zone


def test_zone_rest_idor(client, api, two_clinics):
    a, b, a_zone, a_sched, b_zone = two_clinics
    hb = b["headers"]

    assert [z["id"] for z in api.zones(hb)] == [b_zone]
    assert client.patch(f"{API}/zones/{a_zone}", headers=hb, json={"masking_level": 1}).status_code == 404
    assert client.delete(f"{API}/zones/{a_zone}", headers=hb).status_code == 404
    assert client.post(f"{API}/kiosks/{a_zone}/unpair", headers=hb).status_code == 404

    # A's zone untouched
    zone = next(z for z in api.zones(a["headers"]) if z["id"] == a_zone)
    assert zone["masking_level"] == 65


def test_schedule_idor(client, api, two_clinics):
    a, b, a_zone, a_sched, b_zone = two_clinics
    hb = b["headers"]
    assert client.get(f"{API}/zones/{a_zone}/schedules", headers=hb).status_code == 404
    assert (
        client.post(f"{API}/zones/{a_zone}/schedules", headers=hb, json={"start_time": "10:00"}).status_code == 404
    )
    # Cross-zone schedule id through B's own zone path
    assert client.delete(f"{API}/zones/{b_zone}/schedules/{a_sched}", headers=hb).status_code == 404
    assert (
        client.patch(f"{API}/zones/{b_zone}/schedules/{a_sched}", headers=hb, json={"start_time": "11:00"}).status_code
        == 404
    )
    assert client.delete(f"{API}/zones/{a_zone}/schedules/{a_sched}", headers=hb).status_code == 404
    assert len(client.get(f"{API}/zones/{a_zone}/schedules", headers=a["headers"]).json()) == 1


def test_pair_into_foreign_zone_rejected(client, api, two_clinics):
    a, b, a_zone, _a_sched, _b_zone = two_clinics
    reg = api.register_kiosk()
    assert api.pair(b["headers"], reg["pairing_code"], a_zone).status_code == 404
    boot = client.get(f"{API}/kiosks/me/bootstrap", headers={"X-Device-Token": reg["device_token"]}).json()
    assert boot["paired"] is False


def test_bulk_playback_scoped_to_own_clinic(client, api, two_clinics):
    a, b, a_zone, _a_sched, _b_zone = two_clinics
    res = client.post(f"{API}/zones/bulk/playback", headers=b["headers"], json={"is_playing": False})
    assert res.status_code == 200
    assert all(z["is_playing"] is False for z in res.json())
    assert all(z["is_playing"] is True for z in api.zones(a["headers"]))


def test_ws_command_on_foreign_zone_rejected(client, api, two_clinics):
    a, b, a_zone, _a_sched, _b_zone = two_clinics
    with client.websocket_connect(f"/ws/remote?token={b['access_token']}") as remote_b:
        remote_b.send_json(
            {"type": "COMMAND_UPDATE_ZONE", "zone_id": a_zone, "patch": {"masking_level": 3}, "request_id": "x1"}
        )
        err = remote_b.receive_json()
        assert err["type"] == "COMMAND_ERROR"
        assert err["code"] == "zone_not_found"
        assert err["request_id"] == "x1"
    zone = next(z for z in api.zones(a["headers"]) if z["id"] == a_zone)
    assert zone["masking_level"] == 65


def test_remote_ws_rejects_forged_clinic_claim(client, api, two_clinics):
    a, b, *_ = two_clinics
    # Validly signed token for B's user but claiming A's clinic
    forged = create_access_token(b["user_id"], a["clinic_id"])
    assert_ws_rejected(client, f"/ws/remote?token={forged}")


def test_remote_broadcasts_do_not_leak(client, api, two_clinics):
    a, b, a_zone, _a_sched, b_zone = two_clinics
    with client.websocket_connect(f"/ws/remote?token={a['access_token']}") as remote_a:
        with client.websocket_connect(f"/ws/remote?token={b['access_token']}") as remote_b:
            remote_b.send_json({"type": "COMMAND_UPDATE_ZONE", "zone_id": b_zone, "patch": {"masking_level": 10}})
            assert remote_b.receive_json()["type"] == "STATE_SYNC"
            assert remote_b.receive_json()["type"] == "COMMAND_ACK"
            # A only gets its own traffic: a PING round-trip proves nothing else is queued.
            remote_a.send_json({"type": "PING"})
            assert remote_a.receive_json()["type"] == "PONG"

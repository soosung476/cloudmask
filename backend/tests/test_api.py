"""End-to-end smoke test of the core SaaS lifecycle (signup → kiosk pairing → live control → billing)."""

API = "/api/v1"


def test_full_saas_lifecycle_and_websocket_pairing(client, api):
    signup = client.post(
        f"{API}/auth/signup",
        json={
            "email": "director@clinic.kr",
            "password": "password123",
            "name": "이정민 원장",
            "clinic_name": "고요 정신건강의학과",
            "category": "psychiatry",
        },
    )
    assert signup.status_code == 201
    token = signup.json()["access_token"]
    headers = {"Authorization": f"Bearer {token}"}

    zones = api.zones(headers)
    assert len(zones) == 1
    zone_id = zones[0]["id"]
    assert zones[0]["space_mode"] == "cloud"
    assert zones[0]["fft_enabled"] is False
    assert zones[0]["kiosk_audio_state"] == "unknown"

    sub = api.subscription(headers)
    assert sub["plan_tier"] == "trial" and sub["effective_tier"] == "trial"
    assert sub["max_zones"] == 5

    reg = api.register_kiosk()
    with client.websocket_connect(f"/ws/kiosk?token={reg['device_token']}") as kiosk_ws:
        with client.websocket_connect(f"/ws/remote?token={token}") as remote_ws:
            pair = api.pair(headers, reg["pairing_code"], zone_id)
            assert pair.status_code == 200 and pair.json()["paired"] is True

            assert kiosk_ws.receive_json()["type"] == "PAIRING_COMPLETED"
            status = remote_ws.receive_json()
            assert status["type"] == "DEVICE_STATUS" and status["online"] is True

            remote_ws.send_json(
                {
                    "type": "COMMAND_UPDATE_ZONE",
                    "zone_id": zone_id,
                    "patch": {"space_mode": "canyon", "masking_level": 82, "theme_override": "dark"},
                }
            )
            kiosk_sync = kiosk_ws.receive_json()
            assert kiosk_sync["type"] == "STATE_SYNC"
            assert kiosk_sync["zone"]["space_mode"] == "canyon"
            assert remote_ws.receive_json()["type"] == "STATE_SYNC"
            assert remote_ws.receive_json()["type"] == "COMMAND_ACK"

    boot = client.get(f"{API}/kiosks/me/bootstrap", headers={"X-Device-Token": reg["device_token"]})
    assert boot.status_code == 200 and boot.json()["zone"]["space_mode"] == "canyon"

    # Can't upgrade for free
    assert client.patch(f"{API}/billing/plan", headers=headers, json={"plan_tier": "clinic"}).status_code == 402

    paid = api.issue_key(headers, plan_tier="solo")
    assert paid.status_code == 200
    assert paid.json()["plan_tier"] == "solo" and paid.json()["max_zones"] == 1

    assert client.post(f"{API}/zones", headers=headers, json={"name": "2번 상담실"}).status_code == 403
    assert client.patch(f"{API}/zones/{zone_id}", headers=headers, json={"fft_enabled": True}).status_code == 403

    upgrade = client.patch(f"{API}/billing/plan", headers=headers, json={"plan_tier": "clinic", "billing_cycle": "yearly"})
    assert upgrade.status_code == 200
    assert upgrade.json()["max_zones"] == 5

    assert client.post(f"{API}/zones", headers=headers, json={"name": "2번 상담실", "space_mode": "deep_sea"}).status_code == 201

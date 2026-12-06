import os
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

TEST_DB = Path(__file__).resolve().parent / "test_cloudmask.db"
os.environ["DATABASE_URL"] = f"sqlite+aiosqlite:///{TEST_DB}"

from app.main import app  # noqa: E402


@pytest.fixture(scope="module")
def client():
    if TEST_DB.exists():
        TEST_DB.unlink()
    with TestClient(app) as test_client:
        yield test_client
    if TEST_DB.exists():
        TEST_DB.unlink()


def test_full_saas_lifecycle_and_websocket_pairing(client: TestClient):
    # 1. Signup -> creates 14-day trial + default zone
    signup = client.post(
        "/api/v1/auth/signup",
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

    # 2. Default zone exists & subscription is 14-day trial
    zones = client.get("/api/v1/zones", headers=headers).json()
    assert len(zones) == 1
    zone_id = zones[0]["id"]
    assert zones[0]["space_mode"] == "cloud"
    assert zones[0]["fft_enabled"] is False

    sub = client.get("/api/v1/billing/subscription", headers=headers).json()
    assert sub["plan_tier"] == "trial"
    assert sub["max_zones"] == 5

    # 3. Kiosk registers without login & opens WebSocket
    reg = client.post("/api/v1/kiosks/register", json={"user_agent": "iPadOS Safari"}).json()
    device_token = reg["device_token"]
    pairing_code = reg["pairing_code"]
    assert len(pairing_code) == 6

    with client.websocket_connect(f"/ws/kiosk?token={device_token}") as kiosk_ws:
        with client.websocket_connect(f"/ws/remote?token={token}") as remote_ws:
            # 4. Director pairs kiosk via 6-digit code
            pair = client.post(
                "/api/v1/kiosks/pair",
                headers=headers,
                json={"pairing_code": pairing_code, "zone_id": zone_id},
            )
            assert pair.status_code == 200
            assert pair.json()["paired"] is True

            kiosk_event = kiosk_ws.receive_json()
            assert kiosk_event["type"] == "PAIRING_COMPLETED"
            assert kiosk_event["zone"]["id"] == zone_id

            remote_status = remote_ws.receive_json()
            assert remote_status["type"] == "DEVICE_STATUS"
            assert remote_status["online"] is True

            # 5. Remote sends live zone update via WebSocket -> kiosk receives STATE_SYNC
            remote_ws.send_json(
                {
                    "type": "COMMAND_UPDATE_ZONE",
                    "zone_id": zone_id,
                    "patch": {
                        "space_mode": "canyon",
                        "masking_level": 82,
                        "theme_override": "dark",
                    },
                }
            )
            kiosk_sync = kiosk_ws.receive_json()
            assert kiosk_sync["type"] == "STATE_SYNC"
            assert kiosk_sync["zone"]["space_mode"] == "canyon"
            assert kiosk_sync["zone"]["masking_level"] == 82
            assert kiosk_sync["zone"]["theme_override"] == "dark"

            remote_sync = remote_ws.receive_json()
            assert remote_sync["type"] == "STATE_SYNC"

    # 6. Kiosk bootstrap works with X-Device-Token
    boot = client.get("/api/v1/kiosks/me/bootstrap", headers={"X-Device-Token": device_token})
    assert boot.status_code == 200
    assert boot.json()["paired"] is True
    assert boot.json()["zone"]["space_mode"] == "canyon"

    # 7. Switch to Solo plan -> verify max_zones=1 & Clinic-only features gated
    paid = client.post(
        "/api/v1/billing/toss/issue-key",
        headers=headers,
        json={
            "auth_key": "test_auth_key_1234",
            "customer_key": "cust_test_001",
            "plan_tier": "solo",
            "billing_cycle": "monthly",
        },
    )
    assert paid.status_code == 200
    assert paid.json()["plan_tier"] == "solo"
    assert paid.json()["max_zones"] == 1

    # Solo cannot add 2nd zone
    second_zone = client.post("/api/v1/zones", headers=headers, json={"name": "2번 상담실", "space_mode": "deep_sea"})
    assert second_zone.status_code == 403

    # Solo cannot enable FFT
    fft_try = client.patch(f"/api/v1/zones/{zone_id}", headers=headers, json={"fft_enabled": True})
    assert fft_try.status_code == 403

    # Upgrade to Clinic -> succeeds & unlocks 2nd zone + schedules
    upgrade = client.patch(
        "/api/v1/billing/plan",
        headers=headers,
        json={"plan_tier": "clinic", "billing_cycle": "yearly"},
    )
    assert upgrade.status_code == 200
    assert upgrade.json()["max_zones"] == 5

    second_zone_ok = client.post("/api/v1/zones", headers=headers, json={"name": "2번 상담실", "space_mode": "deep_sea"})
    assert second_zone_ok.status_code == 201

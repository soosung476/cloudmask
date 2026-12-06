from datetime import timedelta

from sqlalchemy import select, update

from app.api.v1 import routes
from app.models.entities import KioskDevice, utcnow

API = "/api/v1"


def _dev_headers(reg: dict) -> dict:
    return {"X-Device-Token": reg["device_token"]}


def test_register_bootstrap_pair_flow(client, api):
    owner = api.signup()
    zone_id = api.first_zone_id(owner["headers"])
    reg = api.register_kiosk()
    assert len(reg["pairing_code"]) == 6 and reg["pairing_code"].isdigit()
    assert reg["device_token"].startswith("cmk_")

    boot = client.get(f"{API}/kiosks/me/bootstrap", headers=_dev_headers(reg)).json()
    assert boot["paired"] is False
    assert boot["pairing_code"] == reg["pairing_code"]

    paired = api.pair(owner["headers"], reg["pairing_code"], zone_id)
    assert paired.status_code == 200
    assert paired.json()["paired"] is True
    assert paired.json()["kiosk_audio_state"] == "unknown"

    boot = client.get(f"{API}/kiosks/me/bootstrap", headers=_dev_headers(reg)).json()
    assert boot["paired"] is True
    assert boot["zone"]["id"] == zone_id
    assert boot["clinic"]["id"] == owner["clinic_id"]
    assert len(boot["schedules"]) == 1  # trial includes schedules

    # Code is single-use
    assert api.pair(owner["headers"], reg["pairing_code"], zone_id).status_code == 404


def test_pairing_code_format_validation(client, api):
    owner = api.signup()
    zone_id = api.first_zone_id(owner["headers"])
    assert api.pair(owner["headers"], "abcdef", zone_id).status_code == 422
    assert api.pair(owner["headers"], "12345", zone_id).status_code == 422
    reg = api.register_kiosk()
    spaced = f"{reg['pairing_code'][:3]} {reg['pairing_code'][3:]}"
    assert api.pair(owner["headers"], spaced, zone_id).status_code == 200


def test_expired_pairing_code_and_refresh_code(client, api):
    owner = api.signup()
    zone_id = api.first_zone_id(owner["headers"])
    reg = api.register_kiosk()

    async def _expire(session):
        await session.execute(
            update(KioskDevice)
            .where(KioskDevice.id == reg["device_id"])
            .values(pairing_expires_at=utcnow() - timedelta(minutes=1))
        )

    api.db(_expire)
    assert api.pair(owner["headers"], reg["pairing_code"], zone_id).status_code == 410

    refreshed = client.post(f"{API}/kiosks/me/refresh-code", headers=_dev_headers(reg))
    assert refreshed.status_code == 200, refreshed.text
    body = refreshed.json()
    assert body["device_id"] == reg["device_id"]
    assert body["device_token"] == reg["device_token"]
    assert body["pairing_code"] != reg["pairing_code"]
    assert len(body["pairing_code"]) == 6

    assert api.pair(owner["headers"], reg["pairing_code"], zone_id).status_code == 404  # old code dead
    assert api.pair(owner["headers"], body["pairing_code"], zone_id).status_code == 200

    # Paired devices cannot refresh a code
    assert client.post(f"{API}/kiosks/me/refresh-code", headers=_dev_headers(reg)).status_code == 409


def test_refresh_code_requires_valid_token(client, api):
    assert client.post(f"{API}/kiosks/me/refresh-code").status_code == 401
    assert client.post(f"{API}/kiosks/me/refresh-code", headers={"X-Device-Token": "cmk_bogus"}).status_code == 401


def test_repair_revokes_previous_device(client, api):
    owner = api.signup()
    zone_id = api.first_zone_id(owner["headers"])
    first = api.paired_kiosk(owner["headers"], zone_id)
    second = api.paired_kiosk(owner["headers"], zone_id)

    assert client.get(f"{API}/kiosks/me/bootstrap", headers=_dev_headers(first)).status_code == 401
    boot = client.get(f"{API}/kiosks/me/bootstrap", headers=_dev_headers(second)).json()
    assert boot["paired"] is True and boot["zone"]["id"] == zone_id


def test_unpair_revokes_token(client, api):
    owner = api.signup()
    zone_id = api.first_zone_id(owner["headers"])
    reg = api.paired_kiosk(owner["headers"], zone_id)

    res = client.post(f"{API}/kiosks/{zone_id}/unpair", headers=owner["headers"])
    assert res.status_code == 200
    assert res.json()["paired"] is False
    assert client.get(f"{API}/kiosks/me/bootstrap", headers=_dev_headers(reg)).status_code == 401
    assert client.post(f"{API}/kiosks/me/refresh-code", headers=_dev_headers(reg)).status_code == 401

    # A fresh registration can pair into the same zone again
    again = api.paired_kiosk(owner["headers"], zone_id)
    assert client.get(f"{API}/kiosks/me/bootstrap", headers=_dev_headers(again)).json()["paired"] is True


def test_delete_zone_revokes_device(client, api):
    owner = api.signup()
    zone = client.post(f"{API}/zones", headers=owner["headers"], json={"name": "2번 상담실"}).json()
    reg = api.paired_kiosk(owner["headers"], zone["id"])
    assert client.delete(f"{API}/zones/{zone['id']}", headers=owner["headers"]).status_code == 204
    assert client.get(f"{API}/kiosks/me/bootstrap", headers=_dev_headers(reg)).status_code == 401


def test_pairing_code_collision_retry(client, api, monkeypatch):
    first = api.register_kiosk()
    codes = iter([first["pairing_code"], first["pairing_code"], "424242"])
    monkeypatch.setattr(routes, "generate_pairing_code", lambda: next(codes))
    second = api.register_kiosk()
    assert second["pairing_code"] == "424242"


def test_expired_code_holder_is_reclaimed(client, api, monkeypatch):
    stale = api.register_kiosk()

    async def _expire(session):
        await session.execute(
            update(KioskDevice)
            .where(KioskDevice.id == stale["device_id"])
            .values(pairing_expires_at=utcnow() - timedelta(minutes=5))
        )

    api.db(_expire)
    monkeypatch.setattr(routes, "generate_pairing_code", lambda: stale["pairing_code"])
    fresh = api.register_kiosk()
    assert fresh["pairing_code"] == stale["pairing_code"]

    async def _stale_code(session):
        res = await session.execute(select(KioskDevice).where(KioskDevice.id == stale["device_id"]))
        return res.scalar_one().pairing_code

    assert api.db(_stale_code) is None


def test_pair_and_register_rate_limited(client, api, override_settings):
    override_settings(rate_limit_pair=2, rate_limit_register=2)
    owner = api.signup()
    zone_id = api.first_zone_id(owner["headers"])
    codes = [api.pair(owner["headers"], "000000", zone_id).status_code for _ in range(3)]
    assert codes == [404, 404, 429]

    statuses = [client.post(f"{API}/kiosks/register", json={}).status_code for _ in range(3)]
    assert statuses == [201, 201, 429]


def test_rate_limit_can_be_disabled(client, api, override_settings):
    override_settings(rate_limit_register=1, rate_limit_enabled=False)
    statuses = [client.post(f"{API}/kiosks/register", json={}).status_code for _ in range(3)]
    assert statuses == [201, 201, 201]

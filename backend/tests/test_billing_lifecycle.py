"""Subscription lifecycle: trial expiry, Toss billing key, plan switches, cancellation, renewal, bulk playback."""

from datetime import timedelta

from sqlalchemy import select, update

from app.models.entities import PaymentLog, Subscription, Zone, utcnow
from conftest import PNG_BYTES

API = "/api/v1"


def _set_subscription(api, clinic_id: str, **values) -> None:
    async def _apply(session):
        await session.execute(update(Subscription).where(Subscription.clinic_id == clinic_id).values(**values))

    api.db(_apply)


def _db_fft_flags(api, clinic_id: str) -> dict[str, bool]:
    async def _read(session):
        res = await session.execute(select(Zone.id, Zone.fft_enabled).where(Zone.clinic_id == clinic_id))
        return dict(res.all())

    return api.db(_read)


def _payment_count(api, clinic_id: str) -> int:
    async def _count(session):
        res = await session.execute(
            select(PaymentLog.id).join(Subscription).where(Subscription.clinic_id == clinic_id)
        )
        return len(res.all())

    return api.db(_count)


def test_new_account_is_on_full_feature_trial(client, api):
    owner = api.signup()
    sub = api.subscription(owner["headers"])
    assert sub["plan_tier"] == "trial"
    assert sub["effective_tier"] == "trial"
    assert sub["status"] == "trialing"
    assert sub["has_billing_key"] is False
    assert sub["cancel_at_period_end"] is False
    assert sub["features"] == {
        "custom_branding": True,
        "schedules": True,
        "local_fft": True,
        "multi_zone": True,
        "room_calibration_basic": True,
        "room_calibration_dual": True,
    }


def test_trial_expiry_blocks_premium_features(client, api):
    owner = api.signup()
    h = owner["headers"]
    zone_id = api.first_zone_id(h)
    assert client.patch(f"{API}/zones/{zone_id}", headers=h, json={"fft_enabled": True}).status_code == 200
    second = client.post(f"{API}/zones", headers=h, json={"name": "2번 상담실"})
    assert second.status_code == 201

    _set_subscription(api, owner["clinic_id"], trial_ends_at=utcnow() - timedelta(minutes=1))

    sub = api.subscription(h)
    assert sub["plan_tier"] == "trial"
    assert sub["effective_tier"] == "expired"
    assert sub["max_zones"] == 1
    assert not any(sub["features"].values())
    assert client.get(f"{API}/auth/me", headers=h).json()["effective_tier"] == "expired"

    # FFT was switched off persistently, not just hidden in responses.
    assert all(z["fft_enabled"] is False for z in api.zones(h))
    assert not any(_db_fft_flags(api, owner["clinic_id"]).values())

    assert client.patch(f"{API}/zones/{zone_id}", headers=h, json={"fft_enabled": True}).status_code == 403
    assert client.post(f"{API}/zones", headers=h, json={"name": "3번 상담실"}).status_code == 403
    assert client.post(f"{API}/zones/{zone_id}/schedules", headers=h, json={"start_time": "10:00"}).status_code == 403
    assert client.patch(f"{API}/clinics/me", headers=h, json={"custom_notice": "안내"}).status_code == 403
    logo = client.post(f"{API}/clinics/me/logo", headers=h, files={"file": ("logo.png", PNG_BYTES, "image/png")})
    assert logo.status_code == 403

    # Basic masking keeps working for existing zones.
    res = client.patch(f"{API}/zones/{zone_id}", headers=h, json={"masking_level": 40})
    assert res.status_code == 200 and res.json()["masking_level"] == 40


def test_plan_change_without_billing_key_rejected(client, api):
    owner = api.signup()
    res = client.patch(f"{API}/billing/plan", headers=owner["headers"], json={"plan_tier": "clinic"})
    assert res.status_code == 402
    sub = api.subscription(owner["headers"])
    assert sub["plan_tier"] == "trial" and sub["has_billing_key"] is False


def test_card_failure_leaves_subscription_untouched(client, api):
    owner = api.signup()
    res = api.issue_key(owner["headers"], plan_tier="clinic", auth_key="auth_fail_1234")
    assert res.status_code == 402
    sub = api.subscription(owner["headers"])
    assert sub["plan_tier"] == "trial" and sub["status"] == "trialing" and sub["has_billing_key"] is False
    assert _payment_count(api, owner["clinic_id"]) == 0


def test_issue_key_switch_and_downgrade_to_solo(client, api):
    owner = api.signup()
    h = owner["headers"]
    zone_id = api.first_zone_id(h)

    paid = api.issue_key(h, plan_tier="clinic")
    assert paid.status_code == 200, paid.text
    body = paid.json()
    assert body["plan_tier"] == body["effective_tier"] == "clinic"
    assert body["status"] == "active"
    assert body["has_billing_key"] is True
    assert body["current_period_end"] is not None
    history = client.get(f"{API}/billing/history", headers=h).json()
    assert [(p["plan_tier"], p["amount_krw"]) for p in history] == [("clinic", 79_000)]

    second = client.post(f"{API}/zones", headers=h, json={"name": "2번 상담실"}).json()
    assert client.patch(f"{API}/zones/{zone_id}", headers=h, json={"fft_enabled": True}).status_code == 200

    # Too many zones for Solo: refused, nothing changes.
    blocked = client.patch(f"{API}/billing/plan", headers=h, json={"plan_tier": "solo"})
    assert blocked.status_code == 400
    assert api.subscription(h)["plan_tier"] == "clinic"

    assert client.delete(f"{API}/zones/{second['id']}", headers=h).status_code == 204
    down = client.patch(f"{API}/billing/plan", headers=h, json={"plan_tier": "solo"})
    assert down.status_code == 200, down.text
    assert down.json()["plan_tier"] == "solo"
    assert down.json()["max_zones"] == 1
    assert down.json()["features"]["local_fft"] is False
    # Downgrade inside a paid period takes effect now without an extra charge.
    assert _payment_count(api, owner["clinic_id"]) == 1

    assert _db_fft_flags(api, owner["clinic_id"]) == {zone_id: False}
    assert client.patch(f"{API}/zones/{zone_id}", headers=h, json={"fft_enabled": True}).status_code == 403
    assert client.post(f"{API}/zones", headers=h, json={"name": "2번 상담실"}).status_code == 403

    # Upgrading charges the new plan immediately.
    up = client.patch(f"{API}/billing/plan", headers=h, json={"plan_tier": "clinic", "billing_cycle": "yearly"})
    assert up.status_code == 200
    assert up.json()["plan_tier"] == "clinic" and up.json()["billing_cycle"] == "yearly"
    history = client.get(f"{API}/billing/history", headers=h).json()
    assert sorted(p["amount_krw"] for p in history) == [79_000, 758_400]
    assert client.post(f"{API}/zones", headers=h, json={"name": "2번 상담실"}).status_code == 201


def test_issue_key_rejects_plan_below_zone_count(client, api):
    owner = api.signup()
    h = owner["headers"]
    assert client.post(f"{API}/zones", headers=h, json={"name": "2번 상담실"}).status_code == 201
    assert api.issue_key(h, plan_tier="solo").status_code == 400
    assert api.subscription(h)["has_billing_key"] is False
    assert _payment_count(api, owner["clinic_id"]) == 0


def test_cancel_keeps_access_until_period_end(client, api):
    owner = api.signup()
    h = owner["headers"]
    assert api.issue_key(h, plan_tier="solo").status_code == 200

    res = client.post(f"{API}/billing/cancel", headers=h)
    assert res.status_code == 200
    body = res.json()
    assert body["cancel_at_period_end"] is True
    assert body["status"] == "active"
    assert body["effective_tier"] == "solo"

    # Re-selecting the plan before the period ends resumes auto-renewal without a charge.
    resumed = client.patch(f"{API}/billing/plan", headers=h, json={"plan_tier": "solo"})
    assert resumed.status_code == 200 and resumed.json()["cancel_at_period_end"] is False
    assert _payment_count(api, owner["clinic_id"]) == 1

    assert client.post(f"{API}/billing/cancel", headers=h).json()["cancel_at_period_end"] is True
    _set_subscription(api, owner["clinic_id"], current_period_end=utcnow() - timedelta(minutes=1))
    sub = api.subscription(h)
    assert sub["status"] == "canceled"
    assert sub["effective_tier"] == "expired"
    assert sub["cancel_at_period_end"] is False
    assert _payment_count(api, owner["clinic_id"]) == 1  # no renewal charge after cancel


def test_lazy_renewal_charges_once(client, api):
    owner = api.signup()
    h = owner["headers"]
    assert api.issue_key(h, plan_tier="solo").status_code == 200
    _set_subscription(api, owner["clinic_id"], current_period_end=utcnow() - timedelta(minutes=1))

    sub = api.subscription(h)
    assert sub["status"] == "active" and sub["effective_tier"] == "solo"
    assert _payment_count(api, owner["clinic_id"]) == 2
    api.subscription(h)
    assert _payment_count(api, owner["clinic_id"]) == 2


def test_bulk_playback_updates_all_zones_and_kiosks(client, api):
    owner = api.signup()
    h = owner["headers"]
    zone_id = api.first_zone_id(h)
    assert client.post(f"{API}/zones", headers=h, json={"name": "2번 상담실"}).status_code == 201
    reg = api.paired_kiosk(h, zone_id)

    with client.websocket_connect(f"/ws/kiosk?token={reg['device_token']}") as kiosk:
        assert kiosk.receive_json()["type"] == "STATE_SYNC"

        res = client.post(f"{API}/zones/bulk/playback", headers=h, json={"is_playing": False})
        assert res.status_code == 200
        assert len(res.json()) == 2
        assert all(z["is_playing"] is False for z in res.json())
        sync = kiosk.receive_json()
        assert sync["type"] == "STATE_SYNC"
        assert sync["zone"]["id"] == zone_id and sync["zone"]["is_playing"] is False

        res = client.post(f"{API}/zones/bulk/playback", headers=h, json={"is_playing": True})
        assert all(z["is_playing"] is True for z in res.json())
        assert kiosk.receive_json()["zone"]["is_playing"] is True

    assert client.post(f"{API}/zones/bulk/playback", headers=h, json={}).status_code == 422
    assert client.post(f"{API}/zones/bulk/playback", json={"is_playing": False}).status_code == 401

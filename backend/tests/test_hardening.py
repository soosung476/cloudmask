"""Critic follow-ups: Toss fail-closed, branding PATCH semantics, trial cancel guard,
per-account login rate limit and Alembic URL escaping."""

import pytest

from app.api.serializers import DEFAULT_NOTICE
from app.migrate import alembic_config
from app.services import toss

API = "/api/v1"


# ── Toss: TOSS_MODE=api without a secret key must fail closed ────────────────


def test_toss_api_mode_without_secret_key_fails_closed(client, api, override_settings):
    owner = api.signup()
    override_settings(toss_mode="api", toss_secret_key="")

    with pytest.raises(toss.TossClientError) as exc:
        toss.is_sandbox()
    assert exc.value.status_code == 503
    assert "TOSS_SECRET_KEY" in exc.value.message

    res = api.issue_key(owner["headers"], plan_tier="clinic")
    assert res.status_code == 503, res.text
    sub = api.subscription(owner["headers"])
    assert sub["plan_tier"] == "trial" and sub["status"] == "trialing" and sub["has_billing_key"] is False
    assert client.get(f"{API}/billing/history", headers=owner["headers"]).json() == []


def test_toss_sandbox_mode_still_works_without_secret_key(client, api, override_settings):
    override_settings(toss_mode="sandbox", toss_secret_key="")
    assert toss.is_sandbox() is True
    owner = api.signup()
    assert api.issue_key(owner["headers"], plan_tier="solo").status_code == 200


# ── Clinic branding PATCH ───────────────────────────────────────────────────


def test_solo_can_update_name_and_theme_without_403(client, api):
    owner = api.signup()
    h = owner["headers"]
    assert api.issue_key(h, plan_tier="solo").status_code == 200

    res = client.patch(f"{API}/clinics/me", headers=h, json={"name": "새 이름 의원", "default_theme": "dark"})
    assert res.status_code == 200, res.text
    assert res.json()["name"] == "새 이름 의원" and res.json()["default_theme"] == "dark"

    # A settings form that re-submits the unchanged notice must not be rejected either.
    current = client.get(f"{API}/clinics/me", headers=h).json()["custom_notice"]
    res = client.patch(f"{API}/clinics/me", headers=h, json={"name": "또 다른 이름", "custom_notice": current})
    assert res.status_code == 200, res.text
    assert res.json()["name"] == "또 다른 이름"

    # Actually changing the notice to new custom text is still a Clinic-plan feature.
    res = client.patch(f"{API}/clinics/me", headers=h, json={"name": "거절", "custom_notice": "새 맞춤 문구"})
    assert res.status_code == 403
    assert client.get(f"{API}/clinics/me", headers=h).json()["name"] == "또 다른 이름"


def test_empty_custom_notice_clears_it(client, api):
    owner = api.signup()
    h = owner["headers"]
    assert client.patch(f"{API}/clinics/me", headers=h, json={"custom_notice": "맞춤 문구"}).json()["custom_notice"] == (
        "맞춤 문구"
    )

    cleared = client.patch(f"{API}/clinics/me", headers=h, json={"custom_notice": ""})
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["custom_notice"] is None
    assert client.get(f"{API}/clinics/me", headers=h).json()["custom_notice"] is None

    # Omitting the field leaves it untouched.
    client.patch(f"{API}/clinics/me", headers=h, json={"custom_notice": "다시 설정"})
    assert client.patch(f"{API}/clinics/me", headers=h, json={"name": "이름만"}).json()["custom_notice"] == "다시 설정"


def test_solo_can_clear_or_reset_notice(client, api):
    owner = api.signup()
    h = owner["headers"]
    assert client.patch(f"{API}/clinics/me", headers=h, json={"custom_notice": "체험 중 문구"}).status_code == 200
    assert api.issue_key(h, plan_tier="solo").status_code == 200

    assert client.patch(f"{API}/clinics/me", headers=h, json={"custom_notice": DEFAULT_NOTICE}).status_code == 200
    res = client.patch(f"{API}/clinics/me", headers=h, json={"custom_notice": "   "})
    assert res.status_code == 200 and res.json()["custom_notice"] is None


# ── Billing: cancelling a free trial ───────────────────────────────────────


def test_cancel_during_trial_is_rejected(client, api):
    owner = api.signup()
    h = owner["headers"]
    res = client.post(f"{API}/billing/cancel", headers=h)
    assert res.status_code == 400
    sub = api.subscription(h)
    assert sub["status"] == "trialing" and sub["effective_tier"] == "trial"
    assert sub["cancel_at_period_end"] is False


# ── Login rate limit: per-account bucket ───────────────────────────────────


def test_login_rate_limited_per_email_across_ips(client, api, override_settings):
    api.signup(email="victim@clinic.kr", password="correct-horse")
    override_settings(rate_limit_login=100, rate_limit_login_email=3, trust_proxy_headers=True)

    def attempt(email: str, ip: str) -> int:
        return client.post(
            f"{API}/auth/login",
            json={"email": email, "password": "wrong-guess"},
            headers={"X-Forwarded-For": ip},
        ).status_code

    # Each attempt comes from a different IP, so only the per-email bucket can trip.
    assert [attempt("victim@clinic.kr", f"10.0.0.{i}") for i in range(3)] == [401, 401, 401]
    assert attempt("VICTIM@clinic.kr", "10.0.0.99") == 429  # case-insensitive bucket
    # Correct password is also blocked while the account bucket is full.
    blocked = client.post(
        f"{API}/auth/login",
        json={"email": "victim@clinic.kr", "password": "correct-horse"},
        headers={"X-Forwarded-For": "10.0.0.100"},
    )
    assert blocked.status_code == 429
    # Other accounts behind the same IP are unaffected.
    assert attempt("someone-else@clinic.kr", "10.0.0.99") == 401


def test_login_still_rate_limited_per_ip(client, api, override_settings):
    override_settings(rate_limit_login=2, rate_limit_login_email=100)
    codes = [
        client.post(f"{API}/auth/login", json={"email": f"user{i}@clinic.kr", "password": "x1"}).status_code
        for i in range(3)
    ]
    assert codes == [401, 401, 429]


# ── Alembic: '%' in URLs must survive ConfigParser interpolation ───────────


def test_alembic_config_escapes_percent_in_url():
    url = "postgresql+psycopg://cloudmask:p%40ss%25word@db:5432/cloudmask"
    cfg = alembic_config(url)
    assert cfg.get_main_option("sqlalchemy.url") == url

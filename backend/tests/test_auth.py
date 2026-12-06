from datetime import datetime, timedelta, timezone

from jose import jwt
from sqlalchemy import select

from app.core.config import settings
from app.core.security import create_refresh_token, decode_access_token, verify_password
from app.models.entities import User

API = "/api/v1"


def _set_cookie_header(res) -> str:
    return "; ".join(res.headers.get_list("set-cookie"))


def test_signup_sets_httponly_refresh_cookie_and_access_token(client, api):
    res = client.post(
        f"{API}/auth/signup",
        json={"email": "Director@Clinic.kr", "password": "password123", "name": "원장", "clinic_name": "고요 의원"},
    )
    assert res.status_code == 201
    body = res.json()
    assert body["email"] == "director@clinic.kr"
    assert body["plan_tier"] == "trial"

    claims = decode_access_token(body["access_token"])
    assert claims and claims["type"] == "access" and claims["clinic_id"] == body["clinic_id"]
    lifetime = claims["exp"] - claims["iat"]
    assert lifetime <= settings.access_token_expire_minutes * 60

    cookie = _set_cookie_header(res)
    assert "cm_refresh_token=" in cookie
    assert "HttpOnly" in cookie
    assert "Path=/api/v1/auth" in cookie
    assert "samesite=lax" in cookie.lower()
    assert client.cookies.get("cm_refresh_token")


def test_refresh_rotates_tokens_and_bearer_keeps_working(client, api):
    login = client.post(
        f"{API}/auth/signup",
        json={"email": "r@clinic.kr", "password": "password123", "name": "원장", "clinic_name": "고요"},
    )
    first_cookie = client.cookies.get("cm_refresh_token")

    res = client.post(f"{API}/auth/refresh")
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["user_id"] == login.json()["user_id"]
    assert "cm_refresh_token=" in _set_cookie_header(res)
    assert client.cookies.get("cm_refresh_token") != first_cookie  # rotated (unique jti)

    me = client.get(f"{API}/auth/me", headers={"Authorization": f"Bearer {body['access_token']}"})
    assert me.status_code == 200
    assert me.json()["effective_tier"] == "trial"


def test_refresh_rejects_missing_invalid_and_access_tokens(client, api):
    client.cookies.clear()
    assert client.post(f"{API}/auth/refresh").status_code == 401

    client.cookies.set("cm_refresh_token", "garbage", path="/api/v1/auth")
    res = client.post(f"{API}/auth/refresh")
    assert res.status_code == 401
    assert "cm_refresh_token=" in _set_cookie_header(res)  # cleared

    owner = api.signup()
    client.cookies.set("cm_refresh_token", owner["access_token"], path="/api/v1/auth")
    assert client.post(f"{API}/auth/refresh").status_code == 401


def test_refresh_token_cannot_be_used_as_bearer(client, api):
    owner = api.signup()
    refresh = create_refresh_token(owner["user_id"], owner["clinic_id"])
    res = client.get(f"{API}/zones", headers={"Authorization": f"Bearer {refresh}"})
    assert res.status_code == 401


def test_legacy_token_without_type_still_accepted(client, api):
    owner = api.signup()
    legacy = jwt.encode(
        {
            "sub": owner["user_id"],
            "clinic_id": owner["clinic_id"],
            "exp": datetime.now(timezone.utc) + timedelta(minutes=5),
        },
        settings.jwt_secret,
        algorithm=settings.jwt_algorithm,
    )
    assert client.get(f"{API}/zones", headers={"Authorization": f"Bearer {legacy}"}).status_code == 200


def test_logout_clears_cookie(client, api):
    client.post(
        f"{API}/auth/signup",
        json={"email": "l@clinic.kr", "password": "password123", "name": "원장", "clinic_name": "고요"},
    )
    res = client.post(f"{API}/auth/logout")
    assert res.status_code == 204
    cookie = _set_cookie_header(res)
    assert "cm_refresh_token=" in cookie
    assert "Max-Age=0" in cookie or "expires=" in cookie.lower()
    assert client.post(f"{API}/auth/refresh").status_code == 401


def test_password_72_byte_limit(client):
    base = {"name": "원장", "clinic_name": "고요"}
    # 73 ASCII bytes
    res = client.post(f"{API}/auth/signup", json={**base, "email": "a@clinic.kr", "password": "a" * 73})
    assert res.status_code == 422
    # 25 Hangul syllables = 75 UTF-8 bytes (only 25 characters!)
    res = client.post(f"{API}/auth/signup", json={**base, "email": "b@clinic.kr", "password": "가" * 25})
    assert res.status_code == 422
    # Exactly 72 bytes is fine
    res = client.post(f"{API}/auth/signup", json={**base, "email": "c@clinic.kr", "password": "가" * 24})
    assert res.status_code == 201
    login = client.post(f"{API}/auth/login", json={"email": "c@clinic.kr", "password": "가" * 24})
    assert login.status_code == 200
    # Over-long login attempt is rejected by validation, not a bcrypt crash
    assert client.post(f"{API}/auth/login", json={"email": "c@clinic.kr", "password": "가" * 30}).status_code == 422
    assert verify_password("x" * 100, "$2b$04$invalidhashvalueinvalidhashvalueinvalidhashvalu") is False


def test_duplicate_email_conflict_case_insensitive(client, api):
    api.signup(email="dup@clinic.kr")
    res = client.post(
        f"{API}/auth/signup",
        json={"email": "DUP@clinic.kr", "password": "password123", "name": "원장", "clinic_name": "다른 의원"},
    )
    assert res.status_code == 409


def test_login_success_and_failures(client, api):
    owner = api.signup(email="login@clinic.kr", password="correct-horse")
    ok = client.post(f"{API}/auth/login", json={"email": "LOGIN@clinic.kr", "password": "correct-horse"})
    assert ok.status_code == 200
    assert ok.json()["clinic_id"] == owner["clinic_id"]
    assert "cm_refresh_token=" in _set_cookie_header(ok)

    wrong = client.post(f"{API}/auth/login", json={"email": "login@clinic.kr", "password": "nope-nope"})
    unknown = client.post(f"{API}/auth/login", json={"email": "ghost@clinic.kr", "password": "nope-nope"})
    assert wrong.status_code == unknown.status_code == 401
    assert wrong.json()["detail"] == unknown.json()["detail"]


def test_login_rate_limited(client, api, override_settings):
    override_settings(rate_limit_login=3)
    payload = {"email": "ghost@clinic.kr", "password": "whatever1"}
    codes = [client.post(f"{API}/auth/login", json=payload).status_code for _ in range(4)]
    assert codes == [401, 401, 401, 429]
    blocked = client.post(f"{API}/auth/login", json=payload)
    assert blocked.status_code == 429
    assert int(blocked.headers["Retry-After"]) >= 1


def test_demo_login_idempotent_and_gated(client, api, override_settings):
    first = client.post(f"{API}/auth/demo")
    assert first.status_code == 200, first.text
    second = client.post(f"{API}/auth/demo")
    assert second.status_code == 200
    assert first.json()["user_id"] == second.json()["user_id"]
    headers = {"Authorization": f"Bearer {second.json()['access_token']}"}
    assert len(api.zones(headers)) == 2

    # The historical hard-coded demo password must not work.
    assert (
        client.post(f"{API}/auth/login", json={"email": "demo@maumgyeol.kr", "password": "demo-password-2026"}).status_code
        == 401
    )

    async def _count(session):
        res = await session.execute(select(User).where(User.email == "demo@maumgyeol.kr"))
        return len(res.scalars().all())

    assert api.db(_count) == 1

    override_settings(allow_demo_login=False)
    assert client.post(f"{API}/auth/demo").status_code == 404


def test_unauthenticated_requests_rejected(client):
    assert client.get(f"{API}/zones").status_code == 401
    assert client.get(f"{API}/zones", headers={"Authorization": "Bearer not-a-jwt"}).status_code == 401


def test_health_reports_database(client):
    res = client.get("/health")
    assert res.status_code == 200
    assert res.json() == {"status": "ok", "service": "cloudmask-api", "database": "ok"}

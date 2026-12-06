"""Shared fixtures: every test gets a fresh SQLite file + empty uploads dir (both in a temp dir)."""

import os
import shutil
import struct
import tempfile
import uuid
from pathlib import Path

import pytest

_TMP_ROOT = Path(tempfile.mkdtemp(prefix="cloudmask-tests-"))
TEST_DB = _TMP_ROOT / "test.db"
UPLOAD_DIR = _TMP_ROOT / "uploads"
UPLOAD_DIR.mkdir(parents=True, exist_ok=True)

# Must be set before `app` is imported anywhere (settings + engine are module-level).
os.environ.update(
    {
        "DATABASE_URL": f"sqlite+aiosqlite:///{TEST_DB}",
        "UPLOAD_DIR": str(UPLOAD_DIR),
        "JWT_SECRET": "cloudmask-test-secret-key-not-for-production-use",
        "BILLING_ENCRYPTION_KEY": "",
        "BCRYPT_ROUNDS": "4",
        "TOSS_MODE": "sandbox",
        "ALLOW_DEMO_LOGIN": "true",
        "DB_AUTO_CREATE": "true",
        "RATE_LIMIT_ENABLED": "true",
        "TRUST_PROXY_HEADERS": "false",
        "COOKIE_SECURE": "false",
        # Tests drive schedule evaluation directly via `evaluate_due_schedules(now)`.
        "ENABLE_BACKGROUND_SCHEDULER": "false",
    }
)

from fastapi.testclient import TestClient  # noqa: E402
from starlette.websockets import WebSocketDisconnect  # noqa: E402

from app.core.config import settings  # noqa: E402
from app.core.database import AsyncSessionLocal  # noqa: E402
from app.core.ratelimit import rate_limiter  # noqa: E402
from app.main import app  # noqa: E402
from app.ws.manager import ws_manager  # noqa: E402

API = "/api/v1"

PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"\x00\x00\x00\rIHDR" + struct.pack(">II", 1, 1) + b"\x08\x06\x00\x00\x00" + b"\x00" * 32
JPEG_BYTES = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01" + b"\x00" * 64 + b"\xff\xd9"
WEBP_BYTES = b"RIFF" + struct.pack("<I", 64) + b"WEBPVP8 " + b"\x00" * 56
SVG_BYTES = b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'


def assert_ws_rejected(client: TestClient, url: str, code: int = 4401) -> None:
    """The server must *accept* the upgrade and then close with `code`.

    Closing before accept turns into an HTTP 403 (→ 1006 in browsers); `websocket_connect`
    would then raise on enter instead of yielding an accepted session.
    """
    with client.websocket_connect(url) as ws:
        with pytest.raises(WebSocketDisconnect) as exc:
            ws.receive_json()
    assert exc.value.code == code


def _wipe_state() -> None:
    for suffix in ("", "-wal", "-shm", "-journal"):
        Path(f"{TEST_DB}{suffix}").unlink(missing_ok=True)
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    for child in UPLOAD_DIR.iterdir():
        if child.is_dir():
            shutil.rmtree(child)
        else:
            child.unlink()
    ws_manager.reset()
    rate_limiter.reset()


@pytest.fixture
def client():
    _wipe_state()
    with TestClient(app) as test_client:
        yield test_client
    _wipe_state()


def pytest_sessionfinish(session, exitstatus):  # noqa: ARG001
    shutil.rmtree(_TMP_ROOT, ignore_errors=True)


@pytest.fixture
def override_settings(monkeypatch):
    def _apply(**values):
        for key, value in values.items():
            monkeypatch.setattr(settings, key, value)

    return _apply


class Api:
    """Thin helper around TestClient for common CloudMask flows."""

    def __init__(self, client: TestClient) -> None:
        self.client = client

    # ── accounts ──
    def signup(self, email: str | None = None, password: str = "password123", clinic_name: str = "고요 의원") -> dict:
        email = email or f"owner-{uuid.uuid4().hex[:8]}@clinic.kr"
        res = self.client.post(
            f"{API}/auth/signup",
            json={"email": email, "password": password, "name": "원장", "clinic_name": clinic_name},
        )
        assert res.status_code == 201, res.text
        body = res.json()
        body["headers"] = {"Authorization": f"Bearer {body['access_token']}"}
        body["password"] = password
        # Avoid cross-account bleed of the refresh cookie between helper calls.
        self.client.cookies.clear()
        return body

    def zones(self, headers: dict) -> list[dict]:
        res = self.client.get(f"{API}/zones", headers=headers)
        assert res.status_code == 200, res.text
        return res.json()

    def first_zone_id(self, headers: dict) -> str:
        return self.zones(headers)[0]["id"]

    def subscription(self, headers: dict) -> dict:
        res = self.client.get(f"{API}/billing/subscription", headers=headers)
        assert res.status_code == 200, res.text
        return res.json()

    def issue_key(self, headers: dict, plan_tier: str = "clinic", billing_cycle: str = "monthly", auth_key: str = "auth_ok_1234"):
        return self.client.post(
            f"{API}/billing/toss/issue-key",
            headers=headers,
            json={"auth_key": auth_key, "plan_tier": plan_tier, "billing_cycle": billing_cycle},
        )

    # ── kiosks ──
    def register_kiosk(self) -> dict:
        res = self.client.post(f"{API}/kiosks/register", json={"user_agent": "pytest-kiosk"})
        assert res.status_code == 201, res.text
        return res.json()

    def pair(self, headers: dict, pairing_code: str, zone_id: str):
        return self.client.post(
            f"{API}/kiosks/pair", headers=headers, json={"pairing_code": pairing_code, "zone_id": zone_id}
        )

    def paired_kiosk(self, headers: dict, zone_id: str) -> dict:
        reg = self.register_kiosk()
        res = self.pair(headers, reg["pairing_code"], zone_id)
        assert res.status_code == 200, res.text
        return reg

    # ── direct DB access on the app's event loop ──
    def db(self, fn):
        async def _runner():
            async with AsyncSessionLocal() as session:
                result = await fn(session)
                await session.commit()
                return result

        return self.client.portal.call(_runner)


@pytest.fixture
def api(client) -> Api:
    return Api(client)

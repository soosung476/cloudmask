"""Clinic logo upload: magic-byte validation, SVG rejection, deletion and safe static serving."""

from pathlib import Path

import pytest
from sqlalchemy import update

from conftest import JPEG_BYTES, PNG_BYTES, SVG_BYTES, UPLOAD_DIR, WEBP_BYTES
from app.models.entities import Clinic

API = "/api/v1"


def _upload(client, headers, data: bytes, filename: str = "logo.png", content_type: str = "image/png"):
    return client.post(f"{API}/clinics/me/logo", headers=headers, files={"file": (filename, data, content_type)})


def _stored_files() -> list[str]:
    return sorted(p.name for p in UPLOAD_DIR.iterdir() if p.is_file())


def test_png_upload_served_with_nosniff(client, api):
    owner = api.signup()
    res = _upload(client, owner["headers"], PNG_BYTES)
    assert res.status_code == 200, res.text
    logo_url = res.json()["logo_url"]
    assert logo_url.startswith("/uploads/") and logo_url.endswith(".png")
    assert _stored_files() == [logo_url.rsplit("/", 1)[1]]

    served = client.get(logo_url)
    assert served.status_code == 200
    assert served.content == PNG_BYTES
    assert served.headers["x-content-type-options"] == "nosniff"
    assert "sandbox" in served.headers["content-security-policy"]

    assert client.get(f"{API}/clinics/me", headers=owner["headers"]).json()["logo_url"] == logo_url


def test_extension_comes_from_magic_bytes_and_replace_removes_old(client, api):
    owner = api.signup()
    jpg = _upload(client, owner["headers"], JPEG_BYTES, "logo.png", "image/png")
    assert jpg.status_code == 200 and jpg.json()["logo_url"].endswith(".jpg")
    webp = _upload(client, owner["headers"], WEBP_BYTES, "logo.bin", "application/octet-stream")
    assert webp.status_code == 200 and webp.json()["logo_url"].endswith(".webp")
    assert _stored_files() == [webp.json()["logo_url"].rsplit("/", 1)[1]]


@pytest.mark.parametrize(
    "data,filename,content_type",
    [
        (SVG_BYTES, "logo.svg", "image/svg+xml"),
        (SVG_BYTES, "logo.png", "image/svg+xml"),  # svg content-type, innocent name
        (PNG_BYTES, "logo.svg", "image/png"),  # svg filename, png bytes
        (SVG_BYTES, "logo.png", "image/png"),  # svg disguised as png
        (b"<html><script>alert(1)</script></html>", "logo.png", "image/png"),
        (b"GIF89a" + b"\x00" * 20, "logo.png", "image/png"),
        (b"", "logo.png", "image/png"),
    ],
)
def test_svg_and_fake_images_rejected(client, api, data, filename, content_type):
    owner = api.signup()
    assert _upload(client, owner["headers"], data, filename, content_type).status_code == 400
    assert client.get(f"{API}/clinics/me", headers=owner["headers"]).json()["logo_url"] is None
    assert _stored_files() == []


def test_oversized_logo_rejected(client, api, override_settings):
    override_settings(max_logo_bytes=64)
    owner = api.signup()
    res = _upload(client, owner["headers"], PNG_BYTES + b"\x00" * 128)
    assert res.status_code == 413
    assert _stored_files() == []


def test_default_2mb_cap(client, api):
    owner = api.signup()
    res = _upload(client, owner["headers"], PNG_BYTES + b"\x00" * (2 * 1024 * 1024))
    assert res.status_code == 413


def test_delete_logo_clears_url_and_file(client, api):
    owner = api.signup()
    logo_url = _upload(client, owner["headers"], PNG_BYTES).json()["logo_url"]

    res = client.delete(f"{API}/clinics/me/logo", headers=owner["headers"])
    assert res.status_code == 200
    assert res.json()["logo_url"] is None
    assert _stored_files() == []
    assert client.get(logo_url).status_code == 404
    assert client.delete(f"{API}/clinics/me/logo", headers=owner["headers"]).status_code == 200  # idempotent


def test_delete_never_escapes_upload_dir(client, api):
    owner = api.signup()
    outside = Path(UPLOAD_DIR).parent / "precious.txt"
    outside.write_text("keep me")

    async def _evil(session):
        await session.execute(
            update(Clinic).where(Clinic.id == owner["clinic_id"]).values(logo_url="/uploads/../precious.txt")
        )

    api.db(_evil)
    try:
        assert client.delete(f"{API}/clinics/me/logo", headers=owner["headers"]).status_code == 200
        assert outside.exists()
    finally:
        outside.unlink(missing_ok=True)


def test_branding_gated_on_solo(client, api):
    owner = api.signup()
    h = owner["headers"]
    _upload(client, h, PNG_BYTES)
    reg = api.paired_kiosk(h, api.first_zone_id(h))
    assert client.patch(f"{API}/clinics/me", headers=h, json={"custom_notice": "맞춤 문구"}).status_code == 200

    assert api.issue_key(h, plan_tier="solo").status_code == 200
    assert _upload(client, h, PNG_BYTES).status_code == 403
    assert client.patch(f"{API}/clinics/me", headers=h, json={"custom_notice": "또 바꿈"}).status_code == 403
    assert client.patch(f"{API}/clinics/me", headers=h, json={"name": "새 이름"}).status_code == 200

    # Kiosk no longer shows the custom branding
    boot = client.get(f"{API}/kiosks/me/bootstrap", headers={"X-Device-Token": reg["device_token"]}).json()
    assert boot["clinic"]["logo_url"] is None
    assert boot["clinic"]["custom_notice"] != "맞춤 문구"

    # Owner can still remove the stored logo
    assert client.delete(f"{API}/clinics/me/logo", headers=h).json()["logo_url"] is None
    assert _stored_files() == []


def test_logo_upload_requires_auth(client):
    assert client.post(f"{API}/clinics/me/logo", files={"file": ("logo.png", PNG_BYTES, "image/png")}).status_code == 401

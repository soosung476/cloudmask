import asyncio
import base64
import hashlib
import secrets
from datetime import datetime, timedelta, timezone
from functools import lru_cache

import bcrypt
from cryptography.fernet import Fernet
from jose import JWTError, jwt

from app.core.config import settings

BCRYPT_MAX_BYTES = 72

ACCESS_TOKEN_TYPE = "access"
REFRESH_TOKEN_TYPE = "refresh"


# ── Passwords ─────────────────────────────────────────────────────────────────


def hash_password(password: str) -> str:
    return bcrypt.hashpw(password.encode("utf-8"), bcrypt.gensalt(rounds=settings.bcrypt_rounds)).decode("utf-8")


def verify_password(password: str, password_hash: str) -> bool:
    raw = password.encode("utf-8")
    if len(raw) > BCRYPT_MAX_BYTES:
        return False
    try:
        return bcrypt.checkpw(raw, password_hash.encode("utf-8"))
    except ValueError:
        return False


@lru_cache(maxsize=1)
def _dummy_hash() -> str:
    return hash_password(secrets.token_urlsafe(16))


async def hash_password_async(password: str) -> str:
    return await asyncio.to_thread(hash_password, password)


async def verify_password_async(password: str, password_hash: str | None) -> bool:
    """Verify off the event loop. When the user is unknown, still spend a full bcrypt
    verification against a dummy hash so response timing does not reveal account existence."""
    if password_hash is None:
        await asyncio.to_thread(verify_password, password, _dummy_hash())
        return False
    return await asyncio.to_thread(verify_password, password, password_hash)


# ── JWT ───────────────────────────────────────────────────────────────────────


def _encode(payload: dict) -> str:
    return jwt.encode(payload, settings.jwt_secret, algorithm=settings.jwt_algorithm)


def create_access_token(subject: str, clinic_id: str) -> str:
    now = datetime.now(timezone.utc)
    payload = {
        "sub": subject,
        "clinic_id": clinic_id,
        "type": ACCESS_TOKEN_TYPE,
        "iat": now,
        "exp": now + timedelta(minutes=settings.access_token_expire_minutes),
    }
    return _encode(payload)


def create_refresh_token(subject: str, clinic_id: str) -> str:
    now = datetime.now(timezone.utc)
    payload = {
        "sub": subject,
        "clinic_id": clinic_id,
        "type": REFRESH_TOKEN_TYPE,
        "jti": secrets.token_urlsafe(16),
        "iat": now,
        "exp": now + timedelta(days=settings.refresh_token_expire_days),
    }
    return _encode(payload)


def _decode(token: str) -> dict | None:
    try:
        return jwt.decode(token, settings.jwt_secret, algorithms=[settings.jwt_algorithm])
    except JWTError:
        return None


def decode_access_token(token: str) -> dict | None:
    """Decode a bearer token. Refresh tokens are rejected; legacy tokens without a type are accepted."""
    payload = _decode(token)
    if not payload:
        return None
    token_type = payload.get("type")
    if token_type not in (None, ACCESS_TOKEN_TYPE):
        return None
    return payload


def decode_refresh_token(token: str) -> dict | None:
    payload = _decode(token)
    if not payload or payload.get("type") != REFRESH_TOKEN_TYPE:
        return None
    return payload


# ── Kiosk devices ─────────────────────────────────────────────────────────────


def generate_device_token() -> str:
    return f"cmk_{secrets.token_urlsafe(32)}"


def hash_device_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def generate_pairing_code() -> str:
    return f"{secrets.randbelow(1_000_000):06d}"


# ── Billing key encryption ────────────────────────────────────────────────────


def _get_fernet() -> Fernet:
    if settings.billing_encryption_key:
        raw = settings.billing_encryption_key.encode("utf-8")
    else:
        digest = hashlib.sha256(settings.jwt_secret.encode("utf-8")).digest()
        raw = base64.urlsafe_b64encode(digest)
    return Fernet(raw)


def encrypt_secret(value: str) -> str:
    return _get_fernet().encrypt(value.encode("utf-8")).decode("utf-8")


def decrypt_secret(value: str) -> str:
    return _get_fernet().decrypt(value.encode("utf-8")).decode("utf-8")

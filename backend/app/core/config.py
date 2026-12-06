from pathlib import Path
from typing import Literal

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    app_name: str = "CloudMask API"
    database_url: str = "sqlite+aiosqlite:///./cloudmask.db"
    # Create missing tables on startup (dev/tests). Docker/production runs `python -m app.migrate`
    # (Alembic upgrade head, stamping legacy create_all databases) and sets DB_AUTO_CREATE=false.
    db_auto_create: bool = True

    # ── Auth ────────────────────────────────────────────────────────────────
    jwt_secret: str = "cloudmask-local-dev-secret-key-please-override-in-prod"
    jwt_algorithm: str = "HS256"
    access_token_expire_minutes: int = 30
    refresh_token_expire_days: int = 14
    refresh_cookie_name: str = "cm_refresh_token"
    refresh_cookie_path: str = "/api/v1/auth"
    cookie_secure: bool = False
    cookie_samesite: Literal["lax", "strict", "none"] = "lax"
    bcrypt_rounds: int = 12
    allow_demo_login: bool = True

    # ── Rate limiting (in-memory, per client IP) ────────────────────────────
    rate_limit_enabled: bool = True
    rate_limit_window_seconds: int = 60
    rate_limit_login: int = 10
    # Per-account bucket: still blocks brute force when many clients share one proxy IP
    # (or an attacker rotates IPs against a single account).
    rate_limit_login_email: int = 10
    rate_limit_pair: int = 10
    rate_limit_register: int = 20
    # When running behind a trusted reverse proxy (e.g. the Next.js frontend), use the
    # right-most X-Forwarded-For entry (the hop appended by the proxy) as the client IP.
    trust_proxy_headers: bool = False

    # ── Billing ─────────────────────────────────────────────────────────────
    billing_encryption_key: str = ""
    # "sandbox": deterministic offline simulation. "api": call TossPayments (test_sk_/live_sk_ keys).
    toss_mode: Literal["sandbox", "api"] = "sandbox"
    toss_secret_key: str = "test_sk_cloudmask_sandbox"
    toss_api_base: str = "https://api.tosspayments.com"
    toss_timeout_seconds: float = 15.0
    trial_days: int = 14
    past_due_grace_days: int = 3

    # ── Misc ────────────────────────────────────────────────────────────────
    cors_origins: str = "http://localhost:3000,http://127.0.0.1:3000"
    upload_dir: str = str(Path(__file__).resolve().parents[2] / "uploads")
    max_logo_bytes: int = 2 * 1024 * 1024

    # ── Background jobs ─────────────────────────────────────────────────────
    # Server-side schedule evaluation (applies due zone schedules even with no remote open).
    enable_background_scheduler: bool = True
    scheduler_interval_seconds: float = 30.0

    @property
    def cors_origin_list(self) -> list[str]:
        return [origin.strip() for origin in self.cors_origins.split(",") if origin.strip()]


settings = Settings()

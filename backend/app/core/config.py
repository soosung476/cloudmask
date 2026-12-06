from pathlib import Path
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    app_name: str = "CloudMask API"
    database_url: str = "sqlite+aiosqlite:///./cloudmask.db"
    jwt_secret: str = "cloudmask-local-dev-secret-key-please-override-in-prod"
    jwt_algorithm: str = "HS256"
    access_token_expire_minutes: int = 60 * 24 * 7
    billing_encryption_key: str = ""
    cors_origins: str = "http://localhost:3000,http://127.0.0.1:3000"
    upload_dir: str = str(Path(__file__).resolve().parents[2] / "uploads")
    toss_secret_key: str = "test_sk_cloudmask_sandbox"
    trial_days: int = 14

    @property
    def cors_origin_list(self) -> list[str]:
        return [origin.strip() for origin in self.cors_origins.split(",") if origin.strip()]


settings = Settings()

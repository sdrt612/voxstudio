from __future__ import annotations

from functools import lru_cache
from typing import Literal

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    app_env: str = "development"
    api_host: str = "0.0.0.0"
    api_port: int = 8000
    log_level: str = "INFO"

    database_url: str = "postgresql+asyncpg://voxstudio:voxstudio_dev@localhost:5432/voxstudio"

    valkey_url: str = "redis://localhost:6379/0"
    celery_broker_enabled: bool = False

    rustfs_endpoint_url: str = "http://localhost:9000"
    rustfs_access_key: str = "rustfsadmin"
    rustfs_secret_key: str = "rustfsadmin"
    rustfs_bucket: str = "voxstudio-media"
    rustfs_region: str = "us-east-1"

    plugin_secret_key: str = "dev-change-me-in-production"
    auth_mode: Literal["single_user", "strict"] = "single_user"
    require_auth: bool = False
    cookie_secure: bool = False
    jwt_expire_minutes: int = 30
    access_token_expire_minutes: int = 30
    refresh_token_expire_days: int = 14
    auto_seed_default_admin: bool = True
    default_admin_username: str = "admin"
    default_admin_password: str = "voxstudio_admin_dev"
    oidc_issuer_url: str = ""
    oidc_client_id: str = ""
    oidc_client_secret: str = ""
    allow_private_plugin_urls: bool = False
    ssrf_allowed_hosts: str = ""

    enable_builtin_mocks: bool = False
    cors_origins: str = "http://localhost:3000,http://127.0.0.1:3000"

    storage_backend: Literal["rustfs", "memory"] = "rustfs"
    limiter_backend: Literal["valkey", "memory"] = "valkey"

    def effective_auth_mode(self) -> Literal["single_user", "strict"]:
        if self.require_auth or self.auth_mode == "strict":
            return "strict"
        return "single_user"

    def ssrf_allowlist(self) -> tuple[str, ...]:
        return tuple(
            h.strip().lower() for h in self.ssrf_allowed_hosts.split(",") if h.strip()
        )


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()

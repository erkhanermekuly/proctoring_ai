"""Конфигурация приложения (12-factor). Секреты — только через окружение/Vault (ТЗ §22)."""

from __future__ import annotations

from functools import lru_cache
from typing import Any, Literal

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=(".env", "../../.env"), env_file_encoding="utf-8", extra="ignore")

    app_env: Literal["development", "test", "staging", "production"] = "development"
    app_name: str = "proctoring"
    app_version: str = "0.1.0"
    log_level: str = "INFO"
    api_prefix: str = "/api/v1"

    database_url: str = "sqlite+aiosqlite:///./proctoring-dev.sqlite3"
    migration_database_url: str | None = None
    db_pool_size: int = 10
    db_max_overflow: int = 20
    db_echo: bool = False

    redis_url: str | None = "redis://localhost:6380/0"
    celery_broker_url: str | None = None
    celery_result_backend: str | None = None

    minio_endpoint: str = "http://localhost:9010"
    minio_public_endpoint: str | None = None
    minio_access_key: str = "proctoring"
    minio_secret_key: str = "change-me-minio-secret"
    minio_region: str = "us-east-1"
    minio_bucket_evidence: str = "evidence"
    minio_bucket_exports: str = "exports"
    minio_bucket_temp: str = "temp"
    minio_bucket_avatars: str = "avatars"
    minio_sse_enabled: bool = False
    presign_upload_ttl_seconds: int = 900
    # Загрузка, начатая (presign), но не завершённая за это время, признаётся несостоявшейся:
    # иначе записи висят в PENDING вечно и создают иллюзию, что доказательство доставлено
    pending_upload_timeout_minutes: int = 60
    presign_download_ttl_seconds: int = 120

    jwt_secret: str = "dev-only-secret-change-me-please-32-bytes!!"
    jwt_issuer: str = "proctoring-api"
    jwt_algorithm: str = "HS256"
    access_token_minutes: int = 15
    refresh_token_days: int = 7
    mfa_token_minutes: int = 5
    # Простой сессии: сервер не продлевает вход, если обновления токена не было дольше этого времени.
    # Держим вровень с клиентским автовыходом (useIdleLogout): клиент выходит сам, сервер страхует
    # случай «вкладку закрыли и вернулись позже» — refresh-токен живёт 7 дней и иначе пустил бы обратно.
    session_idle_minutes: int = 30
    mfa_required_for_admin: bool = True
    cookie_secure: bool = False
    cookie_domain: str | None = None

    cors_origins: list[str] = Field(default_factory=lambda: ["http://localhost:5174", "https://localhost:8088", "http://localhost:8080"])
    frontend_url: str = "https://localhost:8088"
    trusted_proxies: list[str] = Field(default_factory=lambda: ["127.0.0.1", "::1"])

    rate_limit_auth: str = "10/60"
    rate_limit_upload: str = "60/60"
    rate_limit_events: str = "600/60"
    rate_limit_admin: str = "300/60"
    # ход сессии: автосохранение ответов (раз в ~5 с) и heartbeat (раз в 10 с) дают ~20 запросов в минуту;
    # 240 оставляет запас на ретраи после разрыва связи, но отсекает автоматический перебор
    rate_limit_session: str = "240/60"
    # сверка лица дорогая: ограничиваем частоту, попыток идентификации всё равно не больше пяти
    rate_limit_identity: str = "30/60"
    rate_limit_default: str = "1200/60"

    heartbeat_interval_seconds: int = 10
    heartbeat_offline_after_seconds: int = 30
    time_sync_interval_seconds: int = 30
    ws_auth_timeout_seconds: int = 10

    # Live-наблюдение (ТЗ §6: WebRTC только для live-просмотра). По умолчанию ICE без STUN/TURN —
    # хватает в пределах одной сети кампуса; между сетями задайте свой TURN (coturn), например
    # WEBRTC_ICE_SERVERS='[{"urls":"turn:turn.example.edu:3478","username":"u","credential":"p"}]'.
    webrtc_ice_servers: list[dict[str, Any]] = Field(default_factory=list)
    live_frame_max_bytes: int = 350_000

    # ТЗ §16: 5–10 с до и после события. 10 с до — верхняя граница: чем больше контекста
    # перед нарушением видит проктор, тем обоснованнее решение (ADR-025)
    # верхняя граница одной загрузки evidence через backend streaming: клип камеры ~1–3 МБ,
    # запись экрана крупнее; больше 64 МБ — признак ошибки или злоупотребления, а не доказательства
    max_upload_bytes: int = 64 * 1024 * 1024

    evidence_pre_seconds_default: int = 10
    evidence_post_seconds_default: int = 8
    evidence_retention_days_default: int = 90
    audit_retention_days_default: int = 730

    bootstrap_organization_name: str = "University"
    bootstrap_organization_slug: str = "university"
    bootstrap_admin_email: str | None = None
    bootstrap_admin_password: str | None = None
    seed_demo_data: bool = False

    otel_enabled: bool = False
    otel_exporter_otlp_endpoint: str | None = None
    metrics_enabled: bool = True

    smtp_host: str | None = None
    smtp_port: int = 25
    smtp_user: str | None = None
    smtp_password: str | None = None
    smtp_from: str = "proctoring@example.edu"
    smtp_tls: bool = False
    sms_provider: str = "console"

    saas_mode: bool = False

    @field_validator("cors_origins", "trusted_proxies", mode="before")
    @classmethod
    def _split_csv(cls, v):  # noqa: ANN001
        if isinstance(v, str):
            return [s.strip() for s in v.split(",") if s.strip()]
        return v

    @property
    def is_production(self) -> bool:
        return self.app_env == "production"

    @property
    def is_test(self) -> bool:
        return self.app_env == "test"

    @property
    def broker_url(self) -> str | None:
        return self.celery_broker_url or self.redis_url


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()


settings = get_settings()

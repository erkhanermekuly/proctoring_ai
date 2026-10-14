from functools import lru_cache

from pydantic import Field, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

DEVELOPMENT_JWT_SECRET = "development-only-replace-me-at-least-32-bytes"  # noqa: S105
DEVELOPMENT_MINIO_SECRET = "change-minio-me"  # noqa: S105
DEVELOPMENT_MYSQL_PASSWORD = "change-me"  # noqa: S105


class Settings(BaseSettings):
    app_name: str = "Proctoring API"
    app_env: str = "development"
    app_version: str = "0.1.0"
    api_prefix: str = "/api/v1"
    database_url: str = (
        f"mysql+asyncmy://proctoring:{DEVELOPMENT_MYSQL_PASSWORD}@localhost:3306/proctoring"
    )
    migration_database_url: str | None = None
    redis_url: str = "redis://localhost:6379/0"
    jwt_secret: str = Field(default=DEVELOPMENT_JWT_SECRET, min_length=32)
    jwt_issuer: str = "proctoring-api"
    access_token_minutes: int = 15
    refresh_token_days: int = 7
    # Срок действия выданного временного (одноразового) пароля, дней; 0 — бессрочно.
    temporary_password_ttl_days: int = Field(default=7, ge=0, le=365)
    refresh_cookie_name: str = "proctoring_refresh"
    # None → Secure вне development. Явное значение нужно для TLS-терминации на прокси.
    cookie_secure: bool | None = None
    # Лимиты входа: по учётной записи (перебор пароля) и по IP (шум с одного адреса).
    # IP-лимит заметно выше: компьютерный класс или кампус за NAT — это один адрес.
    login_rate_limit_per_minute: int = 10
    login_ip_rate_limit_per_minute: int = 120
    # Роли, которым обязательна MFA (ТЗ §22), через запятую.
    mfa_required_roles: str = "ADMINISTRATOR,EXAM_COMMITTEE"
    mfa_issuer: str = "Proctoring"
    # On-premise: LDAP/Platonus обычно во внутренней сети. Частные адреса разрешены по
    # умолчанию; loopback, link-local и metadata-адреса запрещены всегда (SSRF).
    integration_allow_private_networks: bool = True
    # Отдельные ключи: ротация JWT_SECRET не должна ломать расшифровку секретов интеграций,
    # а утечка одного ключа не должна компрометировать всё. Несколько ключей через запятую —
    # первый используется для шифрования, остальные принимаются при расшифровке (ротация).
    integration_encryption_key: str | None = None
    shuffle_key: str | None = Field(default=None, min_length=32)
    minio_endpoint: str = "localhost:9000"
    # Явный регион отключает лишний запрос региона bucket'а у MinIO.
    minio_region: str = "us-east-1"
    minio_access_key: str = "proctoring"
    minio_secret_key: str = DEVELOPMENT_MINIO_SECRET
    minio_secure: bool = False
    minio_evidence_bucket: str = "proctoring-evidence"
    evidence_max_bytes: int = 50 * 1024 * 1024
    # Записи (клипы и полная запись) хранятся столько дней; это же — окно подачи апелляции:
    # после него подтверждённый инцидент больше не удерживает запись, и она удаляется.
    evidence_retention_days: int = 14
    # Полная запись попытки (камера и микрофон, фрагментами ≤ 2 мин): разбор показывает всю
    # попытку, а не только клипы событий. Около 1,3 МБ в минуту на студента.
    session_recording_enabled: bool = True
    session_recording_video_bps: int = Field(default=150_000, ge=50_000, le=2_000_000)
    evidence_url_ttl_seconds: int = 300
    # Ссылки /api/v1/media/<token>: срок жизни для проверяющих (просмотр evidence, снимков,
    # файлов ответов) и верхняя граница для вложений вопросов во время экзамена.
    media_url_ttl_seconds: int = 300
    media_exam_url_max_seconds: int = 12 * 3600
    question_attachment_max_bytes: int = 5 * 1024 * 1024
    answer_file_max_bytes: int = 10 * 1024 * 1024
    identity_check_max_bytes: int = 2 * 1024 * 1024
    identity_check_retention_days: int = 30
    # Эталон лица (ТЗ §12): роли, которым он обязателен при первом входе (через запятую;
    # пусто — не требуется), каталог моделей и порог сходства. Сравнение выполняет сервер:
    # результат клиента нельзя подделать. SFace: косинусное сходство ≥ 0,363 — рекомендованный
    # авторами модели порог (LFW, точность 99,4 %).
    face_enrollment_required_roles: str = "STUDENT"
    face_consent_version: str = "1.0"
    face_model_dir: str | None = None
    face_match_threshold: float = Field(default=0.363, gt=0, lt=1)
    face_detection_score_threshold: float = Field(default=0.8, gt=0, lt=1)
    # Минимальный размер лица на снимке (px по меньшей стороне рамки): мельче — шаблон
    # ненадёжен, студента просят подойти ближе.
    face_min_size_px: int = 64
    # Анализ лица нагружает CPU: одновременно не больше N снимков на процесс API.
    face_analysis_concurrency: int = Field(default=2, ge=1, le=16)
    # Попыток съёмки лица в минуту на пользователя (эталон и проверка на экзамене).
    face_capture_rate_limit_per_minute: int = 10
    # Живой просмотр камеры/экрана студента проктором (WebRTC, peer-to-peer; сервер только
    # пересылает сигналы). ICE-серверы — JSON-массив RTCIceServer, например
    # [{"urls": "turn:turn.university.kz:3478", "username": "...", "credential": "..."}];
    # пусто — прямое соединение внутри локальной сети.
    live_view_enabled: bool = True
    live_ice_servers: str = ""
    answer_value_max_bytes: int = 64 * 1024
    event_payload_max_bytes: int = 8 * 1024
    # Допуск на часы клиента: started_at события не раньше старта сессии минус past и не
    # позже серверного времени плюс skew.
    event_past_tolerance_minutes: int = 5
    event_clock_skew_seconds: int = 120
    # После дедлайна ответы и submit принимаются ещё grace секунд (сетевые задержки),
    # затем worker завершает сессию сам.
    submission_grace_seconds: int = 60
    ws_token_recheck_seconds: int = 60
    db_pool_size: int = 20
    db_max_overflow: int = 40
    db_pool_timeout_seconds: int = 10
    # ИИ-генерация вопросов банка (app/question_generation.py): OpenAI-совместимый
    # /chat/completions — локальный Ollama/vLLM внутри организации. Пусто — функция выключена.
    ai_questions_base_url: str | None = None
    ai_questions_model: str = "qwen2.5:3b"
    ai_questions_api_key: str | None = None
    # Один запрос к модели — пачка вопросов; на CPU пачка генерируется минутами.
    ai_questions_batch_size: int = Field(default=5, ge=1, le=20)
    ai_questions_timeout_seconds: int = Field(default=900, ge=30, le=3600)
    ai_questions_max_per_job: int = Field(default=60, ge=1, le=200)

    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    @property
    def is_development(self) -> bool:
        return self.app_env == "development"

    @property
    def cookie_secure_effective(self) -> bool:
        return (not self.is_development) if self.cookie_secure is None else self.cookie_secure

    @property
    def integration_encryption_keys(self) -> list[str]:
        if not self.integration_encryption_key:
            return []
        return [item.strip() for item in self.integration_encryption_key.split(",") if item.strip()]

    @property
    def alembic_database_url(self) -> str:
        return self.migration_database_url or self.database_url

    @model_validator(mode="after")
    def reject_development_secrets_outside_development(self) -> "Settings":
        if self.is_development:
            return self
        problems: list[str] = []
        if self.jwt_secret == DEVELOPMENT_JWT_SECRET:
            problems.append("JWT_SECRET must be configured")
        if self.minio_secret_key == DEVELOPMENT_MINIO_SECRET:
            problems.append("MINIO_SECRET_KEY must be configured")
        if f":{DEVELOPMENT_MYSQL_PASSWORD}@" in self.database_url:
            problems.append("DATABASE_URL must not use the development password")
        if not self.integration_encryption_keys:
            problems.append("INTEGRATION_ENCRYPTION_KEY must be configured")
        if not self.shuffle_key:
            problems.append("SHUFFLE_KEY must be configured")
        if self.shuffle_key and self.shuffle_key == self.jwt_secret:
            problems.append("SHUFFLE_KEY must differ from JWT_SECRET")
        if problems:
            raise ValueError("; ".join(problems))
        return self


@lru_cache
def get_settings() -> Settings:
    return Settings()

from functools import lru_cache
from typing import Literal

from pydantic import Field, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

DEVELOPMENT_JWT_SECRET = "development-only-replace-me-at-least-32-bytes"  # noqa: S105
DEVELOPMENT_MINIO_SECRET = "change-minio-me"  # noqa: S105
DEVELOPMENT_MYSQL_PASSWORD = "change-me"  # noqa: S105


class Settings(BaseSettings):
    app_name: str = "Proctoring API"
    app_env: str = "development"
    processing_profile: Literal["SERVER_ASSISTED", "LOCAL_ONLY", "HYBRID_IDENTITY"] = (
        "SERVER_ASSISTED"
    )
    # Critical failure of the pilot: no new attempts of a local profile (LOCAL_ONLY,
    # HYBRID_IDENTITY) on this origin. Running
    # attempts keep their answers and their profile; nobody is switched to recording.
    pilot_paused: bool = False
    admin_controls_enabled: bool = False
    study_release_enabled: bool = False
    studies_enabled: bool = False
    study_model_enabled: bool = False
    dev_admin_user_id: str = ""
    dev_email_mailbox: bool = False
    admin_smtp_host: str = ""
    admin_smtp_port: int = Field(587, ge=1, le=65535)
    admin_smtp_from: str = ""
    admin_smtp_user: str = ""
    admin_smtp_password: str = Field("", repr=False)
    post_test_enabled: bool = False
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
    # Сети самой платформы (docker: шлюз, MySQL/Redis/MinIO, мониторинг), через запятую:
    # исходящие интеграции (callback LMS) туда не ходят никогда — даже когда частные сети
    # разрешены, иначе администратор интеграции достучался бы до внутренних сервисов.
    integration_blocked_networks: str = ""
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
    # Квота одной попытки (клипы + полная запись): ограничивает заполнение MinIO одним
    # клиентом. 4 ГиБ — с большим запасом для трёхчасовой записи при 150 кбит/с и клипах.
    evidence_session_max_bytes: int = Field(default=4 * 1024**3, ge=50 * 1024 * 1024)
    evidence_session_max_items: int = Field(default=3000, ge=10)
    # Записи (клипы и полная запись) хранятся столько дней; это же — окно подачи апелляции:
    # после него подтверждённый инцидент больше не удерживает запись, и она удаляется.
    evidence_retention_days: int = 14
    # Записывается только инцидент (ADR-002): клип из кольцевого буфера браузера вокруг события.
    # Полная запись попытки (камера и микрофон, фрагментами ≤ 2 мин, «Разбор сессий» показывает
    # всю попытку) по умолчанию выключена: ~1,3 МБ в минуту на студента, строка
    # evidence_artifacts и объект MinIO на каждую минуту. Включается явно; выключение действует
    # сразу и на идущие попытки (фрагменты отклоняются с 409 RECORDING_DISABLED).
    session_recording_enabled: bool = False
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
    # Одна проверка пароля (Argon2id) занимает 64 МБ: одновременно не больше N на процесс API,
    # остальные ждут. Без предела одновременный вход группы исчерпывал память контейнера.
    password_hash_concurrency: int = Field(default=2, ge=1, le=16)
    # Анализ лица нагружает CPU: одновременно не больше N снимков на процесс API.
    face_analysis_concurrency: int = Field(default=2, ge=1, le=16)
    # Попыток съёмки лица в минуту на пользователя (эталон и проверка на экзамене).
    face_capture_rate_limit_per_minute: int = 10
    # Сверка кадра с эталоном во время экзамена: раз в ~10 с, чаще — при смене человека в кадре.
    identity_probe_rate_limit_per_minute: int = Field(default=120, ge=1, le=120)
    # LOCAL_ONLY: срок действия очно подтверждённой регистрации устройства (и локального
    # шаблона лица на нём) и время жизни одноразового кода подтверждения.
    device_enrollment_ttl_days: int = Field(default=180, ge=1, le=366)
    device_enrollment_code_minutes: int = Field(default=15, ge=1, le=60)
    # HYBRID_IDENTITY: за сколько минут после подтверждения личности нужно начать экзамен.
    hybrid_admission_minutes: int = Field(default=30, ge=5, le=240)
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
    # /chat/completions — внешний сервис (alem.ai: https://llm.alem.ai/v1, модель qwen3-8, ключ
    # API) или локальный llama.cpp/Ollama/vLLM. Пусто — функция выключена.
    ai_questions_base_url: str | None = None
    ai_questions_model: str = "qwen2.5:3b"
    # Ключ API внешнего сервиса (Bearer). Нужен только процессу question-ai.
    ai_questions_api_key: str | None = None
    # Дополнительные поля тела запроса, JSON-объект. Qwen3 (alem.ai) без «размышлений» — быстрее
    # и без риска потратить весь max_tokens на рассуждение:
    # {"chat_template_kwargs": {"enable_thinking": false}}. Неверный JSON — задания завершаются
    # с NOT_CONFIGURED (API при этом работает).
    ai_questions_extra_body: str = ""
    # Запас токенов на рассуждение для моделей с «размышлением» (добавляется к max_tokens пачки).
    ai_questions_reasoning_tokens: int = Field(default=0, ge=0, le=32768)
    # Отправлять ли модели формулировки уже имеющихся вопросов банка, чтобы она их не повторяла.
    # Содержимое экзамена конфиденциально: для внешнего сервиса (alem.ai) рекомендуется false —
    # тогда повторы с банком отсеиваются только локально, а модели перечисляются лишь вопросы,
    # которые она сама составила в этом задании.
    ai_questions_send_bank_questions: bool = True
    # Один запрос к модели — пачка вопросов; на CPU пачка генерируется минутами.
    ai_questions_batch_size: int = Field(default=5, ge=1, le=20)
    ai_questions_timeout_seconds: int = Field(default=900, ge=30, le=3600)
    ai_questions_max_per_job: int = Field(default=60, ge=1, le=200)
    # Вход через Active Directory университета (app/ad_auth.py), только LDAPS с проверкой
    # сертификата. Пусто в AD_HOST — вход только по локальным учётным записям. Порядок: bind
    # сервисной учётной записью → поиск пользователя под AD_BASE_DN по логину (sAMAccountName,
    # userPrincipalName или mail) → bind под найденной записью с введённым паролем; пароль AD
    # в системе не хранится. При первом входе создаётся учётная запись с ролью по OU:
    # AD_STUDENT_DN → STUDENT, AD_TEACHER_DN → TEACHER; остальные записи каталога (служебные)
    # входят, только если администратор заранее завёл им учётную запись с тем же e-mail.
    ad_host: str = ""  # dc1.kaztbu.edu.kz; несколько контроллеров — через запятую
    ad_port: int = Field(default=636, ge=1, le=65535)
    ad_ca_cert_file: str | None = None  # PEM корневого УЦ домена; пусто — системное хранилище
    ad_base_dn: str = ""
    ad_bind_dn: str = ""
    ad_bind_password: str = ""
    ad_user_filter: str = (
        "(&(objectClass=user)(objectCategory=person)"
        "(!(userAccountControl:1.2.840.113556.1.4.803:=2)))"
    )
    # E-mail учётной записи — mail из AD, иначе userPrincipalName, иначе логин@AD_EMAIL_DOMAIN.
    ad_email_domain: str = ""
    ad_student_dn: str = ""
    ad_teacher_dn: str = ""
    # Организация (slug), в которую входят через AD; пусто — любая активная.
    ad_organization_slug: str = ""
    ad_timeout_seconds: int = Field(default=5, ge=1, le=60)
    # Интеграция с LMS (app/lms_service.py): адрес сайта для ссылок запуска студента
    # (https://proctor.kaztbu.edu.kz; пусто — адрес запроса) и тайм-аут отправки итогов в LMS.
    lms_public_base_url: str | None = None
    lms_delivery_timeout_seconds: int = Field(default=10, ge=1, le=120)

    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    @property
    def controls_active(self) -> bool:
        return self.is_development or self.admin_controls_enabled

    @property
    def studies_active(self) -> bool:
        return self.studies_enabled and (self.is_development or self.study_release_enabled)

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

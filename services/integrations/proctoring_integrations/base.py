"""Базовые интерфейсы адаптеров и переносимые структуры данных (ADR-008)."""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any


class AdapterError(Exception):
    """Ошибка внешней системы или конфигурации адаптера (сообщение без секретов)."""


class AdapterUnavailable(AdapterError):
    """Адаптер недоступен (не установлена optional-зависимость, провайдер не поддерживается)."""


@dataclass
class ExternalUser:
    external_id: str
    email: str
    full_name: str
    username: str | None = None
    student_id: str | None = None
    group_codes: list[str] = field(default_factory=list)
    roles: list[str] = field(default_factory=list)
    department: str | None = None
    locale: str | None = None
    attributes: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class ExternalGroup:
    external_id: str
    code: str
    name: str
    department: str | None = None


@dataclass
class ExternalCourse:
    external_id: str
    code: str
    title: str
    description: str | None = None
    teacher_external_id: str | None = None


@dataclass
class ExternalExam:
    external_id: str
    title: str
    course_external_id: str | None = None
    starts_at: str | None = None  # ISO 8601 UTC
    ends_at: str | None = None
    duration_minutes: int | None = None
    description: str | None = None


@dataclass
class ResultPush:
    student_external_id: str
    exam_external_id: str
    score: float | None
    max_score: float | None
    percent: float | None
    status: str
    completed_at: str | None = None
    session_id: str | None = None
    risk_level: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class BaseAdapter:
    """Общий контракт: конфигурация (несекретная) + секреты (никогда не логируются и не возвращаются)."""

    provider: str = "base"

    def __init__(self, config: dict[str, Any] | None = None, secrets: dict[str, Any] | None = None) -> None:
        self.config: dict[str, Any] = dict(config or {})
        self._secrets: dict[str, Any] = dict(secrets or {})

    def secret(self, key: str, default: Any = None) -> Any:
        return self._secrets.get(key, default)

    async def test_connection(self) -> dict[str, Any]:
        return {"ok": True, "provider": self.provider}

    async def close(self) -> None:
        return None

    def __repr__(self) -> str:  # секреты не попадают в repr/логи
        return f"<{type(self).__name__} provider={self.provider}>"


class IdentityProvider(BaseAdapter):
    """SSO (OIDC/SAML): построение authorization URL, обмен кода, профиль пользователя."""

    async def authorization_url(self, *, state: str, nonce: str, redirect_uri: str, code_verifier: str | None = None) -> str:
        raise NotImplementedError

    async def exchange_code(self, code: str, *, redirect_uri: str, code_verifier: str | None = None, nonce: str | None = None) -> dict[str, Any]:
        raise NotImplementedError

    async def userinfo(self, tokens: dict[str, Any]) -> ExternalUser:
        raise NotImplementedError


class DirectoryProvider(BaseAdapter):
    """Каталог пользователей (LDAP/AD)."""

    async def search_users(self, query: str | None = None, *, limit: int = 1000) -> list[ExternalUser]:
        raise NotImplementedError

    async def search_groups(self, *, limit: int = 1000) -> list[ExternalGroup]:
        raise NotImplementedError

    async def authenticate(self, username: str, password: str) -> ExternalUser:
        raise NotImplementedError


class SisProvider(BaseAdapter):
    """Student Information System (Platonus): студенты, группы, дисциплины, экзамены, результаты."""

    async def fetch_students(self, *, group_code: str | None = None) -> list[ExternalUser]:
        raise NotImplementedError

    async def fetch_groups(self) -> list[ExternalGroup]:
        raise NotImplementedError

    async def fetch_disciplines(self) -> list[ExternalCourse]:
        raise NotImplementedError

    async def fetch_exams(self, *, course_external_id: str | None = None) -> list[ExternalExam]:
        raise NotImplementedError

    async def push_results(self, results: list[ResultPush]) -> dict[str, Any]:
        raise NotImplementedError


class LmsProvider(BaseAdapter):
    """LMS (LTI 1.3): OIDC login init, проверка launch, JWKS инструмента."""

    def login_init_url(self, params: dict[str, Any], *, state: str, nonce: str) -> str:
        raise NotImplementedError

    def validate_launch(self, id_token: str, *, nonce: str) -> dict[str, Any]:
        raise NotImplementedError

    def jwks(self) -> dict[str, Any]:
        raise NotImplementedError


class EmailProvider(BaseAdapter):
    async def send_email(self, to: str, subject: str, body: str, *, html: str | None = None) -> dict[str, Any]:
        raise NotImplementedError


class SmsProvider(BaseAdapter):
    async def send_sms(self, to: str, text: str) -> dict[str, Any]:
        raise NotImplementedError

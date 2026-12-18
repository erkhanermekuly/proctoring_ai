"""Pydantic-модели домена «учётные записи и безопасность» (MFA, пароли, группы, импорт)."""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, EmailStr, Field

TOTP_OR_RECOVERY_MAX = 64


class MfaChallengeResponse(BaseModel):
    """Ответ /auth/login при включённой MFA: токенов и cookie нет, нужен второй шаг."""

    mfa_required: Literal[True] = True
    email_challenge: bool = False
    mfa_token: str
    mfa_expires_at: datetime
    expires_in: int


class EmailChallengeRequest(BaseModel):
    mfa_token: str = Field(min_length=20, max_length=2048)
    email: str = Field(min_length=3, max_length=254)


class MfaVerifyRequest(BaseModel):
    mfa_token: str = Field(min_length=20, max_length=2048)
    # 6 цифр TOTP или одноразовый код восстановления (xxxx-xxxx-xxxx-xxxx).
    code: str = Field(min_length=6, max_length=TOTP_OR_RECOVERY_MAX)


class PasswordChangeRequest(BaseModel):
    # Не передаётся только при принудительной смене временного пароля (must_change_password).
    current_password: str | None = Field(default=None, min_length=1, max_length=128)
    new_password: str = Field(min_length=1, max_length=128)


class MfaStatusResponse(BaseModel):
    enabled: bool
    enabled_at: datetime | None
    required: bool
    pending_setup: bool
    recovery_codes_remaining: int


class MfaSetupResponse(BaseModel):
    secret: str
    otpauth_uri: str
    qr_svg: str


class MfaCodeRequest(BaseModel):
    code: str = Field(min_length=6, max_length=TOTP_OR_RECOVERY_MAX)


class MfaDisableRequest(BaseModel):
    password: str = Field(min_length=1, max_length=128)
    code: str = Field(min_length=6, max_length=TOTP_OR_RECOVERY_MAX)


class RecoveryCodesResponse(BaseModel):
    """Коды показываются один раз: сервер хранит только их SHA-256."""

    recovery_codes: list[str]


class FaceReferenceStatusResponse(BaseModel):
    """Эталон лица текущего пользователя; ``consent_version`` — версия текста согласия,
    которую клиент передаёт в ``X-Face-Consent`` при съёмке."""

    enrolled: bool
    required: bool
    enrolled_at: datetime | None
    consent_version: str


class UserUpdateRequest(BaseModel):
    full_name: str | None = Field(default=None, min_length=2, max_length=255)
    email: EmailStr | None = None
    role_codes: list[str] | None = Field(default=None, min_length=1, max_length=10)


class TemporaryPasswordResponse(BaseModel):
    """Временный пароль показывается администратору один раз."""

    user_id: str
    temporary_password: str
    must_change_password: bool = True
    # До какого момента действует пароль (None — бессрочно, TEMPORARY_PASSWORD_TTL_DAYS=0).
    expires_at: datetime | None = None


class GroupCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    code: str | None = Field(default=None, max_length=64)


class GroupUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    code: str | None = Field(default=None, max_length=64)


class GroupResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    name: str
    code: str | None
    external_id: str | None
    # Преподаватель-владелец (NULL — группа администрации); can_manage — может ли текущий
    # пользователь изменять группу и её состав.
    owner_id: str | None = None
    member_count: int = 0
    can_manage: bool = False
    created_at: datetime


class GroupListResponse(BaseModel):
    items: list[GroupResponse]
    total: int
    limit: int
    offset: int


class GroupMembersRequest(BaseModel):
    user_ids: list[str] = Field(min_length=1, max_length=1000)


class GroupStudentCreateRequest(BaseModel):
    """Новый студент сразу в группе. Пустой пароль — временный пароль генерирует сервер."""

    email: EmailStr
    full_name: str = Field(min_length=2, max_length=255)
    password: str | None = Field(default=None, min_length=1, max_length=128)


class GroupStudentCreateResponse(BaseModel):
    """Временный пароль показывается один раз (только если его сгенерировал сервер)."""

    user_id: str
    email: str
    full_name: str
    group_id: str
    temporary_password: str | None = None
    must_change_password: bool = True
    expires_at: datetime | None = None


class GroupMembersResult(BaseModel):
    group_id: str
    added: int
    already_members: int
    member_count: int


class UserImportError(BaseModel):
    line: int
    code: str
    message: str
    email: str | None = None
    field: str | None = None


class UserImportCredential(BaseModel):
    email: str
    full_name: str
    temporary_password: str


class UserImportStudent(BaseModel):
    """Студент, попавший в систему при импорте: CREATED — новая учётная запись (пароль
    показывается один раз, если его сгенерировал сервер), ADDED — существующий студент,
    добавленный в группу (пароль не меняется)."""

    user_id: str
    email: str
    full_name: str
    status: Literal["CREATED", "ADDED"]
    temporary_password: str | None = None


class UserImportResponse(BaseModel):
    dry_run: bool
    created: int
    skipped: int
    groups_created: int
    memberships_added: int
    errors: list[UserImportError]
    # Только для сгенерированных паролей и только при реальном импорте (не dry_run).
    credentials: list[UserImportCredential]
    # Новые и добавленные в группу пользователи (только при реальном импорте).
    students: list[UserImportStudent] = []
    # Срок действия выданных при импорте временных паролей (None — бессрочно или не выдавались).
    temporary_password_expires_at: datetime | None = None


class IntegrationSyncJobResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    status: str
    direction: str
    idempotency_key: str
    counts: dict[str, int]
    error_code: str | None
    started_at: datetime
    finished_at: datetime | None

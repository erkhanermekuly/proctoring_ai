"""Схемы пользователей, ролей, импорта (ТЗ §10)."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from pydantic import BaseModel, EmailStr, Field, field_validator

from ..core.rbac import RoleCode
from .common import ORMModel

ROLE_CODES = {r.value for r in RoleCode}


def _check_roles(v: list[str]) -> list[str]:
    bad = [r for r in v if r not in ROLE_CODES]
    if bad:
        raise ValueError(f"Неизвестные роли: {', '.join(bad)}")
    return sorted(set(v))


class UserBrief(ORMModel):
    id: str
    email: str
    full_name: str
    student_id: str | None = None
    is_active: bool


class UserDetail(ORMModel):
    id: str
    organization_id: str
    email: str
    username: str | None = None
    full_name: str
    locale: str
    is_active: bool
    mfa_enabled: bool
    auth_provider: str
    external_id: str | None = None
    student_id: str | None = None
    department_id: str | None = None
    accommodations: dict[str, Any] | None = None
    attributes: dict[str, Any] | None = None
    last_login_at: datetime | None = None
    locked_until: datetime | None = None
    created_at: datetime
    updated_at: datetime
    roles: list[str] = Field(default_factory=list)
    groups: list[dict[str, Any]] = Field(default_factory=list)
    has_reference_photo: bool = False


class UserCreate(BaseModel):
    email: EmailStr
    full_name: str = Field(..., min_length=1, max_length=255)
    password: str | None = Field(None, min_length=8, max_length=128)
    roles: list[str] = Field(default_factory=lambda: ["student"])
    username: str | None = Field(None, max_length=128)
    student_id: str | None = Field(None, max_length=64)
    locale: str = Field("ru", pattern="^(ru|kk|en)$")
    department_id: str | None = None
    group_ids: list[str] = Field(default_factory=list)
    accommodations: dict[str, Any] | None = None
    attributes: dict[str, Any] | None = None

    _roles = field_validator("roles")(lambda v: _check_roles(v))


class UserUpdate(BaseModel):
    full_name: str | None = Field(None, min_length=1, max_length=255)
    username: str | None = Field(None, max_length=128)
    student_id: str | None = Field(None, max_length=64)
    locale: str | None = Field(None, pattern="^(ru|kk|en)$")
    department_id: str | None = None
    accommodations: dict[str, Any] | None = None
    attributes: dict[str, Any] | None = None
    email: EmailStr | None = None


class RolesChange(BaseModel):
    add: list[str] = Field(default_factory=list)
    remove: list[str] = Field(default_factory=list)

    _add = field_validator("add")(lambda v: _check_roles(v))
    _remove = field_validator("remove")(lambda v: _check_roles(v))


class ResetPasswordOut(BaseModel):
    user_id: str
    temporary_password: str
    must_change: bool = True


class ImportError_(BaseModel):
    line: int
    email: str | None = None
    error: str


class ImportResult(BaseModel):
    created: int = 0
    updated: int = 0
    skipped: int = 0
    groups_created: int = 0
    errors: list[ImportError_] = Field(default_factory=list)


class AuditEntryOut(BaseModel):
    seq: int
    action: str
    object_type: str
    object_id: str | None = None
    actor_id: str | None = None
    actor_role: str | None = None
    old_values: dict[str, Any] | None = None
    new_values: dict[str, Any] | None = None
    details: dict[str, Any] | None = None
    ip: str | None = None
    created_at: datetime

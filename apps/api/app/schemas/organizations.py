"""Схемы организаций (tenants), подразделений и групп (ТЗ §4, §10)."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from pydantic import BaseModel, Field

from .common import ORMModel


class OrganizationOut(ORMModel):
    id: str
    name: str
    slug: str
    locale_default: str
    timezone: str
    is_active: bool
    branding: dict[str, Any] | None = None
    limits: dict[str, Any] | None = None
    settings: dict[str, Any] | None = None
    created_at: datetime
    updated_at: datetime


class OrganizationSelfUpdate(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=255)
    locale_default: str | None = Field(None, pattern="^(ru|kk|en)$")
    timezone: str | None = Field(None, max_length=64)
    branding: dict[str, Any] | None = None
    settings: dict[str, Any] | None = None


class OrganizationCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=255)
    slug: str = Field(..., min_length=2, max_length=64, pattern=r"^[a-z0-9][a-z0-9-]*$")
    locale_default: str = Field("ru", pattern="^(ru|kk|en)$")
    timezone: str = Field("Asia/Almaty", max_length=64)
    branding: dict[str, Any] | None = None
    limits: dict[str, Any] | None = None
    settings: dict[str, Any] | None = None
    admin_email: str | None = None
    admin_password: str | None = Field(None, min_length=8, max_length=128)


class OrganizationAdminUpdate(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=255)
    is_active: bool | None = None
    locale_default: str | None = Field(None, pattern="^(ru|kk|en)$")
    timezone: str | None = Field(None, max_length=64)
    branding: dict[str, Any] | None = None
    limits: dict[str, Any] | None = None
    settings: dict[str, Any] | None = None


class DepartmentOut(ORMModel):
    id: str
    organization_id: str
    parent_id: str | None = None
    name: str
    code: str | None = None
    external_id: str | None = None
    created_at: datetime


class DepartmentCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=255)
    code: str | None = Field(None, max_length=64)
    parent_id: str | None = None
    external_id: str | None = Field(None, max_length=128)


class DepartmentUpdate(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=255)
    code: str | None = Field(None, max_length=64)
    parent_id: str | None = None
    external_id: str | None = Field(None, max_length=128)


class GroupOut(ORMModel):
    id: str
    organization_id: str
    department_id: str | None = None
    name: str
    code: str
    external_id: str | None = None
    source: str
    member_count: int = 0
    created_at: datetime


class GroupCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=255)
    code: str = Field(..., min_length=1, max_length=64)
    department_id: str | None = None
    external_id: str | None = Field(None, max_length=128)


class GroupUpdate(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=255)
    code: str | None = Field(None, min_length=1, max_length=64)
    department_id: str | None = None
    external_id: str | None = Field(None, max_length=128)


class GroupMemberOut(BaseModel):
    user_id: str
    email: str
    full_name: str
    student_id: str | None = None
    is_active: bool
    joined_at: datetime


class GroupMembersAdd(BaseModel):
    user_ids: list[str] = Field(..., min_length=1, max_length=1000)

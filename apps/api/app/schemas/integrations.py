"""Схемы интеграций (ТЗ §19, ADR-008): подключения без секретов, sync jobs, LDAP login, SSO."""

from __future__ import annotations

import re
from datetime import datetime
from typing import Any

from pydantic import BaseModel, Field, field_validator

PROVIDERS = ("platonus", "moodle_lti", "lti", "lms_rest", "ldap", "oidc", "saml", "smtp", "sms")
SYNC_SCOPES = ("students", "groups", "disciplines", "exams", "results", "all")
_SECRET_KEY = re.compile(r"(password|passwd|secret|token|api_?key|private_key|bind_pw|x509cert|credential)(_pem|_value)?s?$", re.I)


def reject_secret_keys(config: dict[str, Any] | None) -> dict[str, Any] | None:
    """Секреты не хранятся в config — только через secret_ref (env:/file:), ТЗ §22."""
    if not config:
        return config

    def _walk(obj: Any, path: str) -> None:
        if isinstance(obj, dict):
            for k, v in obj.items():
                if _SECRET_KEY.search(str(k)) and v not in (None, "", False):
                    raise ValueError(f"Поле «{path}{k}» похоже на секрет: используйте secret_ref (env:NAME или file:/path)")
                _walk(v, f"{path}{k}.")
        elif isinstance(obj, list):
            for i, v in enumerate(obj):
                _walk(v, f"{path}{i}.")

    _walk(config, "")
    return config


class ConnectionOut(BaseModel):
    id: str
    organization_id: str
    provider: str
    name: str
    config: dict[str, Any]
    secret_ref: str | None = None
    has_secret: bool = False
    is_enabled: bool
    status: str
    status_message: str | None = None
    last_sync_at: datetime | None = None
    schedule_cron: str | None = None
    created_by: str | None = None
    created_at: datetime
    updated_at: datetime


class ConnectionCreate(BaseModel):
    provider: str
    name: str = Field(..., min_length=1, max_length=128)
    config: dict[str, Any] = Field(default_factory=dict)
    secret_ref: str | None = Field(None, max_length=255, pattern=r"^(env|file):.+$")
    is_enabled: bool = True
    schedule_cron: str | None = Field(None, max_length=64)

    @field_validator("provider")
    @classmethod
    def _provider(cls, v: str) -> str:
        if v not in PROVIDERS:
            raise ValueError(f"Провайдер должен быть одним из: {', '.join(PROVIDERS)}")
        return v

    _config = field_validator("config")(lambda v: reject_secret_keys(v))


class ConnectionUpdate(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=128)
    config: dict[str, Any] | None = None
    secret_ref: str | None = Field(None, max_length=255, pattern=r"^(env|file):.+$")
    is_enabled: bool | None = None
    schedule_cron: str | None = Field(None, max_length=64)

    _config = field_validator("config")(lambda v: reject_secret_keys(v))


class ConnectionTestOut(BaseModel):
    ok: bool
    provider: str
    status: str
    message: str | None = None
    details: dict[str, Any] | None = None


class PlatonusSyncIn(BaseModel):
    scope: str = "all"
    exam_id: str | None = None
    connection_id: str | None = None
    group_code: str | None = Field(None, max_length=64)

    @field_validator("scope")
    @classmethod
    def _scope(cls, v: str) -> str:
        if v not in SYNC_SCOPES:
            raise ValueError(f"scope должен быть одним из: {', '.join(SYNC_SCOPES)}")
        return v


class LdapSyncIn(BaseModel):
    connection_id: str | None = None
    query: str | None = Field(None, max_length=255)


class LdapLoginIn(BaseModel):
    username: str = Field(..., min_length=1, max_length=255)
    password: str = Field(..., min_length=1, max_length=255)
    organization_slug: str | None = None
    connection_id: str | None = None


class SsoStartOut(BaseModel):
    authorization_url: str
    state: str
    provider: str
    connection_id: str


class SsoExchangeIn(BaseModel):
    code: str = Field(..., min_length=8, max_length=128)

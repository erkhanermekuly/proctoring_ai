from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel, EmailStr, Field

from .common import ORMModel


class LoginRequest(BaseModel):
    email: EmailStr | str = Field(..., description="Email или username")
    password: str = Field(..., min_length=1, max_length=256)
    organization: str | None = Field(None, description="slug организации (multi-tenant)")


class TokenPair(BaseModel):
    access_token: str
    refresh_token: str | None = None
    token_type: str = "bearer"
    expires_in: int
    mfa_required: bool = False
    mfa_setup_required: bool = False
    mfa_token: str | None = None


class RefreshRequest(BaseModel):
    refresh_token: str | None = None


class MfaVerifyRequest(BaseModel):
    mfa_token: str
    code: str = Field(..., min_length=6, max_length=16)


class MfaSetupResponse(BaseModel):
    secret: str
    otpauth_uri: str


class MfaEnableRequest(BaseModel):
    code: str = Field(..., min_length=6, max_length=8)


class MfaEnableResponse(BaseModel):
    enabled: bool
    recovery_codes: list[str]


class ChangePasswordRequest(BaseModel):
    current_password: str
    new_password: str = Field(..., min_length=10, max_length=256)


class UserOut(ORMModel):
    id: str
    organization_id: str
    email: str
    username: str | None = None
    full_name: str
    locale: str
    is_active: bool
    mfa_enabled: bool
    auth_provider: str
    student_id: str | None = None
    department_id: str | None = None
    last_login_at: datetime | None = None
    created_at: datetime


class MeResponse(BaseModel):
    user: UserOut
    roles: list[str]
    permissions: list[str]
    mfa_passed: bool
    organization: dict
    server_time: datetime

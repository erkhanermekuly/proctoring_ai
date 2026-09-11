"""Пароли (Argon2id), JWT access / refresh rotation, MFA TOTP (ТЗ §22)."""

from __future__ import annotations

import base64
import hashlib
import hmac
import secrets
from datetime import timedelta
from typing import Any

import jwt
import pyotp
from argon2 import PasswordHasher
from argon2.exceptions import VerifyMismatchError

from .config import settings
from .errors import Unauthorized
from .time import utcnow

_hasher = PasswordHasher(time_cost=3, memory_cost=64 * 1024, parallelism=2)


def hash_password(password: str) -> str:
    return _hasher.hash(password)


def verify_password(password: str, password_hash: str | None) -> bool:
    if not password_hash:
        return False
    try:
        return _hasher.verify(password_hash, password)
    except VerifyMismatchError:
        return False
    except Exception:  # noqa: BLE001
        return False


def needs_rehash(password_hash: str) -> bool:
    try:
        return _hasher.check_needs_rehash(password_hash)
    except Exception:  # noqa: BLE001
        return False


# ----------------------------------------------------------------------------- JWT
def _encode(payload: dict[str, Any], minutes: int | None = None, days: int | None = None) -> str:
    now = utcnow()
    exp = now + (timedelta(minutes=minutes) if minutes else timedelta(days=days or 1))
    payload = {**payload, "iat": int(now.timestamp()), "exp": int(exp.timestamp()), "iss": settings.jwt_issuer, "jti": secrets.token_hex(8)}
    return jwt.encode(payload, settings.jwt_secret, algorithm=settings.jwt_algorithm)


def create_access_token(*, user_id: str, organization_id: str | None, roles: list[str], mfa_passed: bool, extra: dict[str, Any] | None = None) -> str:
    payload = {"sub": user_id, "org": organization_id, "roles": roles, "mfa": mfa_passed, "type": "access"}
    if extra:
        payload.update(extra)
    return _encode(payload, minutes=settings.access_token_minutes)


def create_mfa_token(*, user_id: str) -> str:
    return _encode({"sub": user_id, "type": "mfa"}, minutes=settings.mfa_token_minutes)


def create_ws_ticket(*, user_id: str, organization_id: str | None, roles: list[str], scope: str) -> str:
    return _encode({"sub": user_id, "org": organization_id, "roles": roles, "type": "ws", "scope": scope}, minutes=2)


def decode_token(token: str, expected_type: str = "access") -> dict[str, Any]:
    try:
        payload = jwt.decode(token, settings.jwt_secret, algorithms=[settings.jwt_algorithm], issuer=settings.jwt_issuer)
    except jwt.ExpiredSignatureError as exc:
        raise Unauthorized("Срок действия токена истёк", code="token_expired") from exc
    except jwt.PyJWTError as exc:
        raise Unauthorized("Недействительный токен", code="token_invalid") from exc
    if payload.get("type") != expected_type:
        raise Unauthorized("Неверный тип токена", code="token_invalid")
    return payload


# --------------------------------------------------------------------- refresh tokens
def generate_refresh_token() -> str:
    return secrets.token_urlsafe(48)


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def constant_time_equals(a: str, b: str) -> bool:
    return hmac.compare_digest(a.encode(), b.encode())


# ------------------------------------------------------------------------------ MFA
def generate_mfa_secret() -> str:
    return pyotp.random_base32()


def mfa_provisioning_uri(secret: str, email: str) -> str:
    return pyotp.TOTP(secret).provisioning_uri(name=email, issuer_name=settings.app_name)


def verify_mfa_code(secret: str | None, code: str) -> bool:
    if not secret:
        return False
    return pyotp.TOTP(secret).verify(code.strip().replace(" ", ""), valid_window=1)


def generate_recovery_codes(n: int = 8) -> list[str]:
    return [base64.b32encode(secrets.token_bytes(5)).decode().rstrip("=").lower() for _ in range(n)]


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()

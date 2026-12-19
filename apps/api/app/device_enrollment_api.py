"""Личность перед попыткой LOCAL_ONLY без передачи биометрии (план, P0-04).

Основа доверия — университетская учётная запись с MFA и очная регистрация устройства:

1. Студент на своём устройстве снимает шаблон лица. Шаблон шифруется неизвлекаемым ключом и
   остаётся в браузере; на сервер уходит только открытый ключ устройства (``POST
   /account/device-enrollments``). Сервер отвечает одноразовым кодом.
2. Сотрудник очно проверяет документ и вводит код студента (``POST /admin/users/{id}/
   device-enrollments/confirm``). С этого момента регистрация действует ограниченный срок.
3. Перед экзаменом браузер сверяет лицо с шаблоном на устройстве и подписывает вызов сервера
   ключом устройства (``POST /sessions/{id}/identity-local``). Подпись доказывает, что это то
   же устройство; результат сверки подтверждает только непрерывность присутствия.
4. Нет доверенного шаблона (новое устройство, истёк срок, сверка не удалась) — сотрудник
   подтверждает личность очно (``POST /sessions/{id}/identity-local/in-person``).

Сервер хранит факт регистрации и привязку к устройству. Снимки, признаки лица и результат
сравнения в числах сюда не передаются: схемы запросов закрыты (``extra="forbid"``).
"""

import base64
import binascii
import hashlib
import secrets
import uuid
from datetime import datetime, timedelta
from typing import Literal

import jwt
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
from fastapi import APIRouter, Depends, Request, status
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.authz import authorize_session, owned_session
from app.config import get_settings
from app.db import get_db
from app.dependencies import Principal, current_principal, require_permission
from app.errors import api_error
from app.models import (
    DeviceEnrollment,
    DeviceEnrollmentStatus,
    ExamSession,
    LocalIdentityConfirmation,
    SessionStatus,
    User,
)
from app.processing_policy import LOCAL_ONLY, attempt_profile, policy_conflict
from app.rate_limit import RateLimiter, get_rate_limiter, rate_limited_error
from app.schemas import LifecycleResponse
from app.security import TokenError, decode_token
from app.session_lifecycle_api import publish_status
from app.session_rules import lifecycle
from app.timeutils import as_utc, utc_now

router = APIRouter(tags=["device-enrollment"])

MODEL_VERSION = "identity-1"
CHALLENGE_TYPE = "identity_challenge"
CHALLENGE_SECONDS = 120
CODE_ATTEMPTS = 5
ENROLLMENTS_PER_HOUR = 5
IDENTITY_ATTEMPTS_PER_MINUTE = 10
ACTIVE = (DeviceEnrollmentStatus.PENDING, DeviceEnrollmentStatus.CONFIRMED)


class Strict(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")


class DeviceEnrollmentCreate(Strict):
    # SubjectPublicKeyInfo (DER) ключа ECDSA P-256 в base64url: 91 байт.
    public_key: str = Field(min_length=100, max_length=200, pattern=r"^[A-Za-z0-9_-]+$")
    model_version: Literal["identity-1"]


class DeviceEnrollmentResponse(BaseModel):
    id: str
    status: str
    key_fingerprint: str
    model_version: str
    created_at: datetime
    confirmed_at: datetime | None = None
    expires_at: datetime | None = None


class DeviceEnrollmentCreated(DeviceEnrollmentResponse):
    # Код показывается студенту один раз; на сервере остаётся только его хэш.
    code: str
    code_expires_at: datetime


class DeviceEnrollmentList(BaseModel):
    items: list[DeviceEnrollmentResponse]
    # Срок действия подтверждённой регистрации и локального шаблона, дней.
    ttl_days: int
    # Профиль организации LOCAL_ONLY: регистрация устройства имеет смысл.
    local_only: bool


class DeviceEnrollmentConfirm(Strict):
    code: str = Field(pattern=r"^[0-9]{6}$")


class LocalChallengeResponse(BaseModel):
    challenge: str
    expires_in: int
    enrollments: list[DeviceEnrollmentResponse]


class LocalIdentityRequest(Strict):
    enrollment_id: str = Field(min_length=36, max_length=36)
    challenge: str = Field(min_length=20, max_length=1024)
    # Подпись ECDSA P-256/SHA-256 вызова: r‖s, 64 байта в base64url.
    signature: str = Field(min_length=86, max_length=88, pattern=r"^[A-Za-z0-9_-]+=*$")


class InPersonConfirm(Strict):
    # Сотрудник явно подтверждает, что проверил документ очно.
    document_checked: Literal[True]


class LocalIdentityConfirmationResponse(BaseModel):
    id: str
    method: str
    enrollment_id: str | None = None
    confirmed_by: str | None = None
    created_at: datetime


def _decode(value: str) -> bytes:
    try:
        return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))
    except (binascii.Error, ValueError) as exc:
        raise api_error(422, "DEVICE_KEY_INVALID", "Value is not base64url") from exc


def load_device_key(public_key: str) -> tuple[ec.EllipticCurvePublicKey, str]:
    """Ключ устройства и его отпечаток; принимается только ECDSA P-256."""
    der = _decode(public_key)
    try:
        key = serialization.load_der_public_key(der)
    except (ValueError, TypeError) as exc:
        raise api_error(422, "DEVICE_KEY_INVALID", "Public key is not valid") from exc
    if not isinstance(key, ec.EllipticCurvePublicKey) or not isinstance(key.curve, ec.SECP256R1):
        raise api_error(422, "DEVICE_KEY_INVALID", "An ECDSA P-256 key is required")
    return key, hashlib.sha256(der).hexdigest()


def code_hash(enrollment_id: str, code: str) -> str:
    return hashlib.sha256(f"{enrollment_id}:{code}".encode()).hexdigest()


def response(row: DeviceEnrollment) -> DeviceEnrollmentResponse:
    return DeviceEnrollmentResponse(
        id=row.id,
        status=row.status,
        key_fingerprint=row.key_fingerprint,
        model_version=row.model_version,
        created_at=row.created_at,
        confirmed_at=row.confirmed_at,
        expires_at=row.expires_at,
    )


def usable(row: DeviceEnrollment, now: datetime) -> bool:
    """Регистрация подтверждена очно и её срок не истёк."""
    return (
        row.status == DeviceEnrollmentStatus.CONFIRMED
        and row.expires_at is not None
        and as_utc(row.expires_at) > now
    )


async def enrollments_of(
    db: AsyncSession, user_id: str, organization_id: str, *, lock: bool = False
) -> list[DeviceEnrollment]:
    statement = (
        select(DeviceEnrollment)
        .where(
            DeviceEnrollment.user_id == user_id,
            DeviceEnrollment.organization_id == organization_id,
            DeviceEnrollment.status.in_(ACTIVE),
        )
        .order_by(DeviceEnrollment.created_at.desc())
    )
    if lock:
        statement = statement.with_for_update()
    return list((await db.scalars(statement)).all())


def revoke(row: DeviceEnrollment, now: datetime) -> None:
    row.status = DeviceEnrollmentStatus.REVOKED
    row.revoked_at = now
    row.code_hash = None


async def limit(limiter: RateLimiter, key: str, count: int, window: int) -> None:
    decision = await limiter.consume(key, count, window)
    if decision.limited:
        raise rate_limited_error(decision.retry_after)


@router.get("/account/device-enrollments", response_model=DeviceEnrollmentList)
async def my_device_enrollments(
    principal: Principal = Depends(current_principal),
    db: AsyncSession = Depends(get_db),
) -> DeviceEnrollmentList:
    rows = await enrollments_of(db, principal.user.id, principal.organization_id)
    return DeviceEnrollmentList(
        items=[response(row) for row in rows],
        ttl_days=get_settings().device_enrollment_ttl_days,
        local_only=principal.processing_profile == LOCAL_ONLY,
    )


@router.post(
    "/account/device-enrollments",
    response_model=DeviceEnrollmentCreated,
    status_code=status.HTTP_201_CREATED,
)
async def enroll_device(
    payload: DeviceEnrollmentCreate,
    request: Request,
    principal: Principal = Depends(current_principal),
    db: AsyncSession = Depends(get_db),
    limiter: RateLimiter = Depends(get_rate_limiter),
) -> DeviceEnrollmentCreated:
    """Регистрирует устройство: сохраняется открытый ключ, шаблон лица остаётся в браузере."""
    if principal.processing_profile != LOCAL_ONLY:
        raise policy_conflict(["PROCESSING_PROFILE"])
    settings = get_settings()
    _, fingerprint = load_device_key(payload.public_key)
    user_id, organization_id = principal.user.id, principal.organization_id
    await limit(limiter, f"device-enroll:{user_id}", ENROLLMENTS_PER_HOUR, 3600)
    now = utc_now()
    # Новый шаблон на том же устройстве никем не проверен: прежние регистрации этого ключа
    # (в том числе подтверждённая) больше не действуют.
    for row in await enrollments_of(db, user_id, organization_id, lock=True):
        if row.key_fingerprint == fingerprint or row.status == DeviceEnrollmentStatus.PENDING:
            revoke(row, now)
    code = f"{secrets.randbelow(10**6):06d}"
    enrollment_id = str(uuid.uuid4())
    row = DeviceEnrollment(
        id=enrollment_id,
        organization_id=organization_id,
        user_id=user_id,
        status=DeviceEnrollmentStatus.PENDING,
        public_key=payload.public_key,
        key_fingerprint=fingerprint,
        model_version=payload.model_version,
        code_hash=code_hash(enrollment_id, code),
        code_expires_at=now + timedelta(minutes=settings.device_enrollment_code_minutes),
        code_attempts=0,
        created_at=now,
    )
    db.add(row)
    add_audit_log(
        db,
        request=request,
        action="device_enrollment.created",
        object_type="device_enrollment",
        object_id=enrollment_id,
        organization_id=organization_id,
        actor_id=user_id,
        new_values={"key_fingerprint": fingerprint, "model_version": payload.model_version},
    )
    created = DeviceEnrollmentCreated(
        **response(row).model_dump(), code=code, code_expires_at=row.code_expires_at
    )
    await db.commit()
    return created


@router.delete(
    "/account/device-enrollments/{enrollment_id}", status_code=status.HTTP_204_NO_CONTENT
)
async def forget_device(
    enrollment_id: str,
    request: Request,
    principal: Principal = Depends(current_principal),
    db: AsyncSession = Depends(get_db),
) -> None:
    rows = await enrollments_of(db, principal.user.id, principal.organization_id, lock=True)
    row = next((item for item in rows if item.id == enrollment_id), None)
    if row is None:
        raise api_error(404, "DEVICE_ENROLLMENT_NOT_FOUND", "Device enrollment not found")
    revoke(row, utc_now())
    add_audit_log(
        db,
        request=request,
        action="device_enrollment.revoked",
        object_type="device_enrollment",
        object_id=row.id,
        organization_id=principal.organization_id,
        actor_id=principal.user.id,
    )
    await db.commit()


async def staff_target(db: AsyncSession, principal: Principal, user_id: str) -> User:
    user = await db.get(User, user_id)
    if user is None or user.organization_id != principal.organization_id:
        raise api_error(404, "USER_NOT_FOUND", "User not found")
    return user


@router.get("/admin/users/{user_id}/device-enrollments", response_model=DeviceEnrollmentList)
async def user_device_enrollments(
    user_id: str,
    principal: Principal = Depends(require_permission("identity.review")),
    db: AsyncSession = Depends(get_db),
) -> DeviceEnrollmentList:
    user = await staff_target(db, principal, user_id)
    rows = await enrollments_of(db, user.id, principal.organization_id)
    return DeviceEnrollmentList(
        items=[response(row) for row in rows],
        ttl_days=get_settings().device_enrollment_ttl_days,
        local_only=principal.processing_profile == LOCAL_ONLY,
    )


@router.post(
    "/admin/users/{user_id}/device-enrollments/confirm", response_model=DeviceEnrollmentResponse
)
async def confirm_device(
    user_id: str,
    payload: DeviceEnrollmentConfirm,
    request: Request,
    principal: Principal = Depends(require_permission("identity.review")),
    db: AsyncSession = Depends(get_db),
) -> DeviceEnrollmentResponse:
    """Сотрудник очно проверил документ и вводит код с устройства студента."""
    user = await staff_target(db, principal, user_id)
    if user.id == principal.user.id:
        raise api_error(403, "SELF_CONFIRMATION_FORBIDDEN", "Another employee must confirm")
    now = utc_now()
    pending = [
        row
        for row in await enrollments_of(db, user.id, principal.organization_id, lock=True)
        if row.status == DeviceEnrollmentStatus.PENDING
    ]
    if not pending:
        raise api_error(409, "DEVICE_ENROLLMENT_NOT_PENDING", "No enrollment awaits confirmation")
    row = pending[0]
    expired = row.code_expires_at is None or as_utc(row.code_expires_at) <= now
    matches = (
        not expired
        and row.code_hash is not None
        and secrets.compare_digest(row.code_hash, code_hash(row.id, payload.code))
    )
    if not matches:
        row.code_attempts += 1
        exhausted = expired or row.code_attempts >= CODE_ATTEMPTS
        if exhausted:
            revoke(row, now)
        await db.commit()
        raise api_error(
            409 if exhausted else 422,
            "DEVICE_ENROLLMENT_CODE_EXPIRED" if exhausted else "DEVICE_ENROLLMENT_CODE_INVALID",
            "The code is not valid; the student registers the device again"
            if exhausted
            else "The code does not match",
        )
    row.status = DeviceEnrollmentStatus.CONFIRMED
    row.confirmed_by = principal.user.id
    row.confirmed_at = now
    row.expires_at = now + timedelta(days=get_settings().device_enrollment_ttl_days)
    row.code_hash = None
    row.code_expires_at = None
    add_audit_log(
        db,
        request=request,
        action="device_enrollment.confirmed",
        object_type="device_enrollment",
        object_id=row.id,
        organization_id=principal.organization_id,
        actor_id=principal.user.id,
        new_values={"user_id": user.id, "expires_at": row.expires_at.isoformat()},
    )
    result = response(row)
    await db.commit()
    return result


@router.post(
    "/admin/device-enrollments/{enrollment_id}/revoke", status_code=status.HTTP_204_NO_CONTENT
)
async def revoke_device(
    enrollment_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("identity.review")),
    db: AsyncSession = Depends(get_db),
) -> None:
    row = await db.scalar(
        select(DeviceEnrollment)
        .where(
            DeviceEnrollment.id == enrollment_id,
            DeviceEnrollment.organization_id == principal.organization_id,
            DeviceEnrollment.status.in_(ACTIVE),
        )
        .with_for_update()
    )
    if row is None:
        raise api_error(404, "DEVICE_ENROLLMENT_NOT_FOUND", "Device enrollment not found")
    revoke(row, utc_now())
    add_audit_log(
        db,
        request=request,
        action="device_enrollment.revoked",
        object_type="device_enrollment",
        object_id=row.id,
        organization_id=principal.organization_id,
        actor_id=principal.user.id,
        new_values={"user_id": row.user_id},
    )
    await db.commit()


def local_identity_step(session: ExamSession) -> None:
    """Локальное подтверждение — только для попытки LOCAL_ONLY на шаге проверки личности."""
    if attempt_profile(session) != LOCAL_ONLY:
        raise policy_conflict(["PROCESSING_PROFILE"])
    if session.status != SessionStatus.IDENTITY_CHECK:
        raise api_error(
            409, "SESSION_STATE_INVALID", "Identity is not being checked", status=session.status
        )


def issue_challenge(session: ExamSession) -> str:
    settings = get_settings()
    now = utc_now()
    return jwt.encode(
        {
            "type": CHALLENGE_TYPE,
            "sub": session.student_id,
            "sid": session.id,
            "jti": uuid.uuid4().hex,
            "iss": settings.jwt_issuer,
            "iat": now,
            "exp": now + timedelta(seconds=CHALLENGE_SECONDS),
        },
        settings.jwt_secret,
        algorithm="HS256",
    )


@router.post(
    "/sessions/{session_id}/identity-local/challenge", response_model=LocalChallengeResponse
)
async def local_identity_challenge(
    session_id: str,
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
    limiter: RateLimiter = Depends(get_rate_limiter),
) -> LocalChallengeResponse:
    """Одноразовый вызов для подписи ключом устройства и действующие регистрации студента."""
    session = await owned_session(db, session_id, principal)
    local_identity_step(session)
    await limit(limiter, f"identity-local:{session.id}", IDENTITY_ATTEMPTS_PER_MINUTE, 60)
    now = utc_now()
    rows = await enrollments_of(db, principal.user.id, principal.organization_id)
    return LocalChallengeResponse(
        challenge=issue_challenge(session),
        expires_in=CHALLENGE_SECONDS,
        enrollments=[response(row) for row in rows if usable(row, now)],
    )


def verify_signature(public_key: str, challenge: str, signature: str) -> bool:
    key, _ = load_device_key(public_key)
    raw = _decode(signature)
    if len(raw) != 64:
        return False
    der = encode_dss_signature(int.from_bytes(raw[:32], "big"), int.from_bytes(raw[32:], "big"))
    try:
        key.verify(der, challenge.encode(), ec.ECDSA(hashes.SHA256()))
    except InvalidSignature:
        return False
    return True


async def confirm_session(
    db: AsyncSession,
    session: ExamSession,
    *,
    method: str,
    enrollment_id: str | None,
    confirmed_by: str | None,
    request: Request,
) -> LifecycleResponse:
    session.status = SessionStatus.READY
    confirmation = LocalIdentityConfirmation(
        organization_id=session.organization_id,
        session_id=session.id,
        user_id=session.student_id,
        method=method,
        enrollment_id=enrollment_id,
        confirmed_by=confirmed_by,
    )
    db.add(confirmation)
    add_audit_log(
        db,
        request=request,
        action="identity.confirmed_locally"
        if method == "LOCAL_DEVICE"
        else "identity.confirmed_in_person",
        object_type="exam_session",
        object_id=session.id,
        organization_id=session.organization_id,
        actor_id=confirmed_by or session.student_id,
        new_values={"method": method, "enrollment_id": enrollment_id},
    )
    result = lifecycle(session)
    result.identity_decision = "MATCH"
    await db.commit()
    await publish_status(session, "student", "review")
    return result


@router.post("/sessions/{session_id}/identity-local", response_model=LifecycleResponse)
async def local_identity(
    session_id: str,
    payload: LocalIdentityRequest,
    request: Request,
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
    limiter: RateLimiter = Depends(get_rate_limiter),
) -> LifecycleResponse:
    """Сверка прошла на устройстве: сервер проверяет регистрацию и подпись ключа устройства.

    Изображение, признаки лица и величина сходства не принимаются. Подпись подтверждает
    устройство, а локальная сверка — непрерывность присутствия того, кто был проверен очно.
    """
    session = await owned_session(db, session_id, principal, lock=True)
    local_identity_step(session)
    await limit(limiter, f"identity-local:{session.id}", IDENTITY_ATTEMPTS_PER_MINUTE, 60)
    try:
        claims = decode_token(payload.challenge, CHALLENGE_TYPE)
    except TokenError as exc:
        raise api_error(422, "IDENTITY_CHALLENGE_INVALID", "Challenge is not valid") from exc
    if claims.get("sid") != session.id or claims.get("sub") != principal.user.id:
        raise api_error(422, "IDENTITY_CHALLENGE_INVALID", "Challenge belongs to another attempt")
    row = await db.scalar(
        select(DeviceEnrollment).where(
            DeviceEnrollment.id == payload.enrollment_id,
            DeviceEnrollment.user_id == principal.user.id,
            DeviceEnrollment.organization_id == principal.organization_id,
        )
    )
    if row is None or not usable(row, utc_now()):
        raise api_error(409, "DEVICE_NOT_ENROLLED", "The device has no confirmed enrollment")
    if not verify_signature(row.public_key, payload.challenge, payload.signature):
        raise api_error(422, "DEVICE_SIGNATURE_INVALID", "Signature does not match the device")
    return await confirm_session(
        db, session, method="LOCAL_DEVICE", enrollment_id=row.id, confirmed_by=None, request=request
    )


@router.post("/sessions/{session_id}/identity-local/in-person", response_model=LifecycleResponse)
async def in_person_identity(
    session_id: str,
    payload: InPersonConfirm,
    request: Request,
    principal: Principal = Depends(require_permission("identity.review")),
    db: AsyncSession = Depends(get_db),
) -> LifecycleResponse:
    """Утверждённая альтернатива: сотрудник проверил документ студента очно."""
    session = await authorize_session(db, principal, session_id, lock=True)
    local_identity_step(session)
    if session.student_id == principal.user.id:
        raise api_error(403, "SELF_CONFIRMATION_FORBIDDEN", "Another employee must confirm")
    return await confirm_session(
        db,
        session,
        method="IN_PERSON",
        enrollment_id=None,
        confirmed_by=principal.user.id,
        request=request,
    )


@router.get(
    "/sessions/{session_id}/identity-local",
    response_model=list[LocalIdentityConfirmationResponse],
)
async def local_identity_confirmations(
    session_id: str,
    principal: Principal = Depends(require_permission("identity.review")),
    db: AsyncSession = Depends(get_db),
) -> list[LocalIdentityConfirmationResponse]:
    session = await authorize_session(db, principal, session_id)
    rows = await db.scalars(
        select(LocalIdentityConfirmation)
        .where(LocalIdentityConfirmation.session_id == session.id)
        .order_by(LocalIdentityConfirmation.created_at)
    )
    return [
        LocalIdentityConfirmationResponse(
            id=row.id,
            method=row.method,
            enrollment_id=row.enrollment_id,
            confirmed_by=row.confirmed_by,
            created_at=row.created_at,
        )
        for row in rows
    ]

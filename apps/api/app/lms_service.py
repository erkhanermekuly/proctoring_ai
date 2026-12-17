"""Интеграция с LMS (MOOC): тест → экзамен, студент → ссылка запуска, результат → LMS.

Поток:

1. LMS присылает тест ``PUT /integrations/lms/exams/{external_id}`` (подписанный запрос).
   Опубликованный экзамен менять нельзя, поэтому новый состав вопросов — новая версия
   (``lms_exam_links``); прежние версии архивируются, когда в них нет открытых попыток.
2. LMS запрашивает ссылку ``POST /integrations/lms/launches``: студент находится или создаётся
   (только роль STUDENT, без пароля), экзамен назначается, выдаётся одноразовый токен на
   ``LAUNCH_TTL_SECONDS``. Браузер открывает ``<LMS_PUBLIC_BASE_URL>/#lms_launch=<токен>``
   (фрагмент не попадает в журналы и Referer), SPA меняет токен на обычную сессию
   ``POST /auth/lms/launch``.
3. Worker (задача ``lms_results``) замечает изменения итога попыток LMS-экзаменов (сдача,
   оценка, завершение проктором, переоткрытие), пишет событие в outbox ``lms_result_events``
   и отправляет его в ``callback_url`` LMS подписанным POST с повторами. Те же события LMS
   может забрать сама: ``GET /integrations/lms/results?after=<id>``.

Подпись (оба направления): ``X-LMS-Signature = hex(HMAC-SHA256(secret, canonical))``, где
``canonical = timestamp \\n nonce \\n METHOD \\n path[?query] \\n hex(SHA-256(body))``;
отметка времени — ±``SIGNATURE_TOLERANCE_SECONDS``, nonce одноразовый.
"""

import asyncio
import hashlib
import hmac
import json
import logging
import re
import secrets
import time
from datetime import datetime, timedelta
from decimal import Decimal
from typing import Any, Literal
from urllib.parse import urlsplit

import httpx
from pydantic import BaseModel, EmailStr, Field
from redis.exceptions import RedisError
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.config import get_settings
from app.db import get_session_factory
from app.errors import api_error
from app.exam_service import load_exam_with_questions, publish_problems, set_exam_questions
from app.integration_secrets import decrypt_secret, encrypt_secret
from app.lms_models import (
    LmsClient,
    LmsDeliveryStatus,
    LmsExamLink,
    LmsLaunch,
    LmsResultEvent,
    LmsUserLink,
)
from app.models import (
    OPEN_SESSION_STATUSES,
    AnswerOption,
    Exam,
    ExamAssignment,
    ExamSession,
    ExamStatus,
    ProctoringIncident,
    Question,
    QuestionBank,
    ResultsVisibility,
    Role,
    SessionRisk,
    SessionStatus,
    User,
    UserStatus,
)
from app.question_rules import question_problems
from app.redis_client import get_redis
from app.security import hash_temporary_password_async, token_hash
from app.timeutils import as_utc, utc_now

logger = logging.getLogger(__name__)

SIGNATURE_TOLERANCE_SECONDS = 300
NONCE_TTL_SECONDS = 2 * SIGNATURE_TOLERANCE_SECONDS
TIMESTAMP_PATTERN = re.compile(r"[0-9]{1,12}")
LAUNCH_TTL_SECONDS = 300
STUDENT_ROLE = "STUDENT"
DEFAULT_WINDOW_DAYS = 5 * 365
FINISHED_STATUSES = frozenset({SessionStatus.COMPLETED, SessionStatus.TERMINATED})
# Повторы доставки: 1, 2, 5, 15, 30 минут, затем раз в час; после MAX_DELIVERY_ATTEMPTS — FAILED
# (событие остаётся доступно LMS через pull).
DELIVERY_BACKOFF_MINUTES = (1, 2, 5, 15, 30, 60)
MAX_DELIVERY_ATTEMPTS = 30
DELIVERY_BATCH = 100

# ---------------------------------------------------------------------------- подпись


def body_digest(body: bytes) -> str:
    return hashlib.sha256(body).hexdigest()


def canonical_request(method: str, path: str, timestamp: str, nonce: str, body: bytes) -> bytes:
    return "\n".join([timestamp, nonce, method.upper(), path, body_digest(body)]).encode()


def sign(secret: str, method: str, path: str, timestamp: str, nonce: str, body: bytes) -> str:
    message = canonical_request(method, path, timestamp, nonce, body)
    return hmac.new(secret.encode(), message, hashlib.sha256).hexdigest()


def signed_headers(
    client_key: str, secret: str, method: str, path: str, body: bytes
) -> dict[str, str]:
    timestamp = str(int(time.time()))
    nonce = secrets.token_hex(16)
    return {
        "X-LMS-Client": client_key,
        "X-LMS-Timestamp": timestamp,
        "X-LMS-Nonce": nonce,
        "X-LMS-Signature": sign(secret, method, path, timestamp, nonce, body),
    }


_local_nonces: dict[str, float] = {}


async def remember_nonce(client_key: str, nonce: str) -> bool:
    """False — nonce уже был (повтор запроса). Redis общий для реплик; при его сбое —
    список процесса (как token_denylist: сбой Redis не должен останавливать интеграцию)."""
    key = f"lms:nonce:{client_key}:{nonce}"
    now = time.monotonic()
    expires = _local_nonces.get(key)
    if expires is not None and expires > now:
        return False
    _local_nonces[key] = now + NONCE_TTL_SECONDS
    if len(_local_nonces) > 10_000:
        for stale in [k for k, until in _local_nonces.items() if until <= now]:
            _local_nonces.pop(stale, None)
    try:
        stored = await get_redis().set(key, "1", ex=NONCE_TTL_SECONDS, nx=True)
    except RedisError:
        logger.warning("LMS nonce store unavailable in Redis; using the process-local list")
        return True
    return bool(stored)


def reset_local_nonces() -> None:
    _local_nonces.clear()


def signature_error(code: str = "LMS_SIGNATURE_INVALID") -> Exception:
    return api_error(401, code, "The LMS request signature is missing or invalid")


async def authenticate_client(
    db: AsyncSession,
    *,
    method: str,
    path: str,
    headers: dict[str, str],
    body: bytes,
) -> LmsClient:
    """Проверка подписанного запроса LMS; возвращает активного клиента.

    Ключ, деактивированный администратором прокторинга, при верной подписи получает
    403 ``LMS_CLIENT_DISABLED`` (а не «неверная подпись»): LMS показывает понятную ошибку."""
    client_key = headers.get("x-lms-client", "")
    timestamp = headers.get("x-lms-timestamp", "")
    nonce = headers.get("x-lms-nonce", "")
    signature = headers.get("x-lms-signature", "").lower()
    # Только ASCII-цифры: str.isdigit() пропускает «²» и другие Unicode-цифры, на которых int()
    # падал бы с 500 до проверки подписи.
    if (
        not client_key
        or not TIMESTAMP_PATTERN.fullmatch(timestamp)
        or not 8 <= len(nonce) <= 64
        or not signature
    ):
        raise signature_error()
    if abs(time.time() - int(timestamp)) > SIGNATURE_TOLERANCE_SECONDS:
        raise signature_error("LMS_TIMESTAMP_INVALID")
    client = await db.scalar(select(LmsClient).where(LmsClient.client_key == client_key))
    secret = decrypt_secret(client.secret_encrypted) if client else None
    if client is None or not secret:
        raise signature_error()
    expected = sign(secret, method, path, timestamp, nonce, body)
    if not hmac.compare_digest(expected, signature):
        raise signature_error()
    if not await remember_nonce(client_key, nonce):
        raise signature_error("LMS_REQUEST_REPLAYED")
    if not client.is_active:
        raise api_error(
            403, "LMS_CLIENT_DISABLED", "The LMS API key has been deactivated in proctoring"
        )
    client.last_used_at = utc_now()
    return client


# ---------------------------------------------------------------------------- клиенты (ключи API)

SERVICE_ROLE = "TEACHER"


def new_client_secret() -> str:
    return secrets.token_urlsafe(48)


def normalized_origins(values: list[str]) -> list[str]:
    """Origin'ы возврата студента: ``https://host[:port]`` без пути; неверный — ValueError."""
    origins = []
    for value in values:
        origin = origin_of(value.strip())
        if origin is None:
            raise ValueError(f"Invalid origin: {value}")
        origins.append(origin)
    return sorted(set(origins))


async def create_client(
    db: AsyncSession,
    *,
    organization_id: str,
    name: str,
    callback_url: str | None,
    return_origins: list[str],
    actor_id: str | None = None,
    request: Any = None,
) -> tuple[LmsClient, str]:
    """Новый ключ API для LMS и его служебный пользователь (роль TEACHER, вход невозможен —
    автор банков и экзаменов интеграции). Секрет возвращается один раз и хранится зашифрованным."""
    role = await db.scalar(
        select(Role).where(Role.organization_id == organization_id, Role.code == SERVICE_ROLE)
    )
    if role is None:
        raise api_error(503, "LMS_NOT_CONFIGURED", f"The {SERVICE_ROLE} role is missing")
    client_key = "lms_" + secrets.token_hex(12)
    secret = new_client_secret()
    service_user = User(
        organization_id=organization_id,
        email=f"{client_key}@lms.service.invalid",
        full_name=f"LMS: {name}"[:255],
        password_hash=await hash_temporary_password_async(secrets.token_urlsafe(32)),
        roles=[role],
        must_change_password=False,
    )
    db.add(service_user)
    await db.flush()
    client = LmsClient(
        organization_id=organization_id,
        name=name.strip()[:255],
        client_key=client_key,
        secret_encrypted=encrypt_secret(secret) or "",
        callback_url=callback_url or None,
        return_origins_json=normalized_origins(return_origins),
        service_user_id=service_user.id,
    )
    db.add(client)
    await db.flush()
    add_audit_log(
        db,
        request=request,
        action="lms.client_created",
        object_type="lms_client",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=client.id,
        new_values={"name": client.name, "client_key": client_key, "callback_url": callback_url},
    )
    return client, secret


async def rotate_client_secret(
    db: AsyncSession, client: LmsClient, *, actor_id: str | None = None, request: Any = None
) -> str:
    secret = new_client_secret()
    client.secret_encrypted = encrypt_secret(secret) or ""
    add_audit_log(
        db,
        request=request,
        action="lms.client_secret_rotated",
        object_type="lms_client",
        organization_id=client.organization_id,
        actor_id=actor_id,
        object_id=client.id,
    )
    return secret


def update_client(
    db: AsyncSession,
    client: LmsClient,
    changes: dict[str, Any],
    *,
    actor_id: str | None = None,
    request: Any = None,
) -> dict[str, Any]:
    """Имя, адрес итогов, origin'ы возврата, активность. Деактивация сразу закрывает API
    (LMS получает 403 LMS_CLIENT_DISABLED) и ссылки запуска; итоги копятся до включения."""
    applied: dict[str, Any] = {}
    if changes.get("name") is not None:
        client.name = changes["name"].strip()[:255]
        applied["name"] = client.name
    if "callback_url" in changes:
        client.callback_url = changes["callback_url"] or None
        applied["callback_url"] = client.callback_url
    if changes.get("return_origins") is not None:
        client.return_origins_json = normalized_origins(changes["return_origins"])
        applied["return_origins"] = client.return_origins_json
    if changes.get("is_active") is not None:
        client.is_active = bool(changes["is_active"])
        applied["is_active"] = client.is_active
    add_audit_log(
        db,
        request=request,
        action="lms.client_updated",
        object_type="lms_client",
        organization_id=client.organization_id,
        actor_id=actor_id,
        object_id=client.id,
        new_values=applied,
    )
    return applied


# ---------------------------------------------------------------------------- тест → экзамен


class LmsQuestionIn(BaseModel):
    type: Literal["SINGLE_CHOICE", "MULTIPLE_CHOICE"] = "SINGLE_CHOICE"
    prompt: str = Field(min_length=1, max_length=20000)
    options: list[str] = Field(min_length=2, max_length=100)
    # Позиции верных вариантов (с нуля): ровно одна для SINGLE_CHOICE.
    correct: list[int] = Field(min_length=1, max_length=100)
    points: Decimal = Field(default=Decimal(1), gt=0, le=10000)


class LmsExamIn(BaseModel):
    title: str = Field(min_length=2, max_length=255)
    description: str | None = Field(default=None, max_length=20000)
    duration_minutes: int = Field(ge=1, le=1440)
    max_attempts: int = Field(default=1, ge=1, le=100)
    questions: list[LmsQuestionIn] = Field(min_length=1, max_length=1000)
    randomize_questions: bool = False
    randomize_options: bool = False
    requires_camera: bool = True
    requires_microphone: bool = True
    requires_screen_share: bool = False
    requires_identity_check: bool = True
    results_visibility: ResultsVisibility = ResultsVisibility.IMMEDIATE
    allowed_materials: str | None = Field(default=None, max_length=5000)
    # Конец окна экзамена; по умолчанию — через DEFAULT_WINDOW_DAYS (курсы без расписания).
    available_until: datetime | None = None


class LmsExamOut(BaseModel):
    exam_id: str
    external_id: str
    version: int
    changed: bool
    question_count: int


def content_hash(payload: LmsExamIn) -> str:
    raw = json.dumps(payload.model_dump(mode="json"), sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(raw.encode()).hexdigest()


def correct_answer(question: LmsQuestionIn) -> int | list[int]:
    if question.type == "SINGLE_CHOICE":
        return question.correct[0] if len(question.correct) == 1 else -1
    return sorted(set(question.correct))


def exam_problems(payload: LmsExamIn) -> list[dict[str, Any]]:
    errors: list[dict[str, Any]] = []
    for index, question in enumerate(payload.questions):
        if question.type == "SINGLE_CHOICE" and len(question.correct) != 1:
            errors.append(
                {
                    "index": index,
                    "problems": [{"field": "correct", "code": "SINGLE_ANSWER_REQUIRED"}],
                }
            )
            continue
        details = question_problems(
            question.type,
            [text.strip() for text in question.options],
            None,
            correct_answer(question),
        )
        if details:
            errors.append({"index": index, "problems": details})
    return errors


async def latest_exam_link(
    db: AsyncSession, client_id: str, external_id: str
) -> LmsExamLink | None:
    return await db.scalar(
        select(LmsExamLink)
        .where(LmsExamLink.client_id == client_id, LmsExamLink.external_id == external_id)
        .order_by(LmsExamLink.version.desc())
        .limit(1)
    )


async def archive_idle_versions(
    db: AsyncSession, client_id: str, external_id: str, keep_exam_id: str
) -> int:
    """Прежние версии теста скрываются у студентов, когда в них не осталось открытых попыток."""
    archived = 0
    old_exams = list(
        await db.scalars(
            select(Exam)
            .join(LmsExamLink, LmsExamLink.exam_id == Exam.id)
            .where(
                LmsExamLink.client_id == client_id,
                LmsExamLink.external_id == external_id,
                Exam.id != keep_exam_id,
                Exam.status == ExamStatus.PUBLISHED,
            )
        )
    )
    for exam in old_exams:
        open_sessions = await db.scalar(
            select(func.count(ExamSession.id)).where(
                ExamSession.exam_id == exam.id, ExamSession.status.in_(OPEN_SESSION_STATUSES)
            )
        )
        if not open_sessions:
            exam.status = ExamStatus.ARCHIVED
            exam.updated_at = utc_now()
            archived += 1
    return archived


async def upsert_exam(
    db: AsyncSession, client: LmsClient, external_id: str, payload: LmsExamIn, request: Any = None
) -> LmsExamOut:
    digest = content_hash(payload)
    current = await latest_exam_link(db, client.id, external_id)
    if current is not None and current.content_hash == digest:
        exam = await db.get(Exam, current.exam_id)
        if exam is not None and exam.status == ExamStatus.PUBLISHED:
            await archive_idle_versions(db, client.id, external_id, exam.id)
            await db.commit()
            return LmsExamOut(
                exam_id=exam.id,
                external_id=external_id,
                version=current.version,
                changed=False,
                question_count=len(payload.questions),
            )

    problems = exam_problems(payload)
    if problems:
        raise api_error(422, "LMS_EXAM_INVALID", "Some questions cannot be graded", errors=problems)
    now = utc_now()
    ends_at = (
        as_utc(payload.available_until)
        if payload.available_until
        else now + timedelta(days=DEFAULT_WINDOW_DAYS)
    )
    if ends_at <= now + timedelta(minutes=payload.duration_minutes):
        raise api_error(
            422,
            "LMS_EXAM_INVALID",
            "available_until must leave room for the exam duration",
            errors=[{"field": "available_until", "code": "EXAM_WINDOW_INVALID"}],
        )

    version = (current.version + 1) if current else 1
    organization_id, author_id = client.organization_id, client.service_user_id
    bank = QuestionBank(
        organization_id=organization_id,
        name=f"LMS {client.name} · {external_id} · v{version}"[:255],
        description=f"{payload.title} (LMS {client.name}, тест {external_id}, версия {version})",
        created_by=author_id,
    )
    db.add(bank)
    await db.flush()
    question_ids: list[str] = []
    for item in payload.questions:
        question = Question(
            organization_id=organization_id,
            bank_id=bank.id,
            question_type=item.type,
            prompt=item.prompt,
            content_json=None,
            correct_answer_json=correct_answer(item),
            points=item.points,
            created_by=author_id,
        )
        db.add(question)
        await db.flush()
        for position, text in enumerate(item.options):
            db.add(AnswerOption(question_id=question.id, text=text.strip(), position=position))
        question_ids.append(question.id)
    exam = Exam(
        organization_id=organization_id,
        title=payload.title.strip(),
        description=payload.description,
        # Окно открывается сразу: студент приходит по ссылке, когда LMS его допустила.
        starts_at=now - timedelta(minutes=1),
        ends_at=ends_at,
        duration_minutes=payload.duration_minutes,
        max_attempts=payload.max_attempts,
        randomize_questions=payload.randomize_questions,
        randomize_options=payload.randomize_options,
        requires_camera=payload.requires_camera,
        requires_microphone=payload.requires_microphone,
        requires_screen_share=payload.requires_screen_share,
        requires_identity_check=payload.requires_identity_check,
        allowed_materials=payload.allowed_materials,
        results_visibility=payload.results_visibility,
        created_by=author_id,
    )
    db.add(exam)
    await db.flush()
    exam_id = exam.id
    await set_exam_questions(db, exam_id, question_ids)
    loaded = await load_exam_with_questions(db, exam_id)
    if loaded is None:
        raise api_error(500, "LMS_EXAM_SYNC_FAILED", "The exam was not saved")
    problems = publish_problems(loaded, list(loaded.questions))
    if problems:
        await db.rollback()
        raise api_error(422, "LMS_EXAM_INVALID", "Exam cannot be published", errors=problems)
    loaded.status = ExamStatus.PUBLISHED
    db.add(
        LmsExamLink(
            client_id=client.id,
            external_id=external_id,
            version=version,
            content_hash=digest,
            exam_id=exam_id,
            bank_id=bank.id,
        )
    )
    add_audit_log(
        db,
        request=request,
        action="lms.exam_synced",
        object_type="exam",
        organization_id=organization_id,
        actor_id=author_id,
        object_id=exam_id,
        new_values={
            "client": client.name,
            "external_id": external_id,
            "version": version,
            "question_count": len(question_ids),
        },
    )
    try:
        await db.flush()
    except IntegrityError as exc:
        # Параллельная синхронизация того же теста уже создала эту версию.
        await db.rollback()
        raise api_error(409, "LMS_EXAM_SYNC_CONFLICT", "The test is being synced, retry") from exc
    await archive_idle_versions(db, client.id, external_id, exam_id)
    await db.commit()
    return LmsExamOut(
        exam_id=exam_id,
        external_id=external_id,
        version=version,
        changed=True,
        question_count=len(question_ids),
    )


# ---------------------------------------------------------------------------- запуск


class LmsUserIn(BaseModel):
    external_id: str = Field(min_length=1, max_length=255)
    email: EmailStr
    full_name: str = Field(min_length=1, max_length=255)


class LmsLaunchIn(BaseModel):
    exam_external_id: str = Field(min_length=1, max_length=255)
    user: LmsUserIn
    return_url: str | None = Field(default=None, max_length=2000)


class LmsAttemptOut(BaseModel):
    session_id: str
    attempt_number: int
    status: str
    grading_status: str | None


class LmsLaunchOut(BaseModel):
    launch_url: str
    expires_at: datetime
    exam_id: str
    exam_version: int
    assignment_id: str
    user_id: str
    attempts: list[LmsAttemptOut]


def origin_of(url: str) -> str | None:
    parts = urlsplit(url)
    if parts.scheme not in {"http", "https"} or not parts.hostname:
        return None
    return f"{parts.scheme}://{parts.netloc}".lower()


def ensure_return_url(client: LmsClient, return_url: str | None) -> None:
    if return_url is None:
        return
    allowed = {origin.rstrip("/").lower() for origin in client.return_origins_json or []}
    if origin_of(return_url) not in allowed:
        raise api_error(422, "LMS_RETURN_URL_FORBIDDEN", "return_url is not an allowed LMS origin")


def user_conflict() -> Exception:
    return api_error(
        409,
        "LMS_USER_CONFLICT",
        "This e-mail belongs to a staff account; LMS launches are for students only",
    )


async def resolve_student(db: AsyncSession, client: LmsClient, data: LmsUserIn) -> User:
    """Студент LMS: по связи external_id, иначе по e-mail, иначе новый (роль STUDENT, без пароля).

    Учётные записи с любой другой ролью не связываются: ссылка запуска входит без пароля и не
    должна открывать доступ персонала."""
    organization_id = client.organization_id
    email = str(data.email).lower()
    full_name = " ".join(data.full_name.split())
    link = await db.scalar(
        select(LmsUserLink).where(
            LmsUserLink.client_id == client.id, LmsUserLink.external_id == data.external_id
        )
    )
    user = await db.get(User, link.user_id) if link else None
    linked_by_email = False
    if user is None:
        user = await db.scalar(
            select(User).where(User.organization_id == organization_id, User.email == email)
        )
        linked_by_email = user is not None
    if user is None:
        role = await db.scalar(
            select(Role).where(Role.organization_id == organization_id, Role.code == STUDENT_ROLE)
        )
        if role is None:
            raise api_error(503, "LMS_NOT_CONFIGURED", "The STUDENT role is missing")
        user = User(
            organization_id=organization_id,
            email=email,
            full_name=full_name,
            # Пароль никому не известен: студент LMS входит только по ссылке запуска.
            password_hash=await hash_temporary_password_async(secrets.token_urlsafe(32)),
            roles=[role],
            must_change_password=False,
        )
        db.add(user)
        await db.flush()
    if {role.code for role in user.roles} != {STUDENT_ROLE}:
        raise user_conflict()
    if user.status != UserStatus.ACTIVE:
        raise api_error(409, "LMS_USER_DISABLED", "The student account is disabled")
    if user.mfa_enabled_at is not None:
        # Ссылка запуска входит без пароля и без второго фактора: учётную запись с MFA она
        # не открывает (иначе LMS — или её пользователь с чужим e-mail — обходили бы MFA).
        raise api_error(
            409,
            "LMS_USER_CONFLICT",
            "This student account uses two-factor authentication; sign in with the password",
        )
    # Существующую учётную запись, найденную по e-mail, LMS не переименовывает: ФИО в ней
    # ведёт университет (Platonus, администратор). Имя синхронизируется только у связанных.
    if not linked_by_email and user.full_name != full_name:
        user.full_name = full_name
    if link is None:
        db.add(LmsUserLink(client_id=client.id, external_id=data.external_id, user_id=user.id))
    elif link.user_id != user.id:
        link.user_id = user.id
    return user


async def ensure_assignment(
    db: AsyncSession, client: LmsClient, exam_id: str, user_id: str
) -> ExamAssignment:
    assignment = await db.scalar(
        select(ExamAssignment).where(
            ExamAssignment.exam_id == exam_id, ExamAssignment.student_id == user_id
        )
    )
    if assignment is None:
        assignment = ExamAssignment(
            organization_id=client.organization_id,
            exam_id=exam_id,
            student_id=user_id,
            assigned_by=client.service_user_id,
        )
        db.add(assignment)
        await db.flush()
    return assignment


def launch_base_url(fallback: str) -> str:
    return (get_settings().lms_public_base_url or fallback).rstrip("/")


async def create_launch(
    db: AsyncSession, client: LmsClient, payload: LmsLaunchIn, *, base_url: str, request: Any = None
) -> LmsLaunchOut:
    ensure_return_url(client, payload.return_url)
    link = await latest_exam_link(db, client.id, payload.exam_external_id)
    if link is None:
        raise api_error(404, "LMS_EXAM_NOT_FOUND", "The test has not been sent to proctoring yet")
    exam = await db.get(Exam, link.exam_id)
    if exam is None or exam.status != ExamStatus.PUBLISHED:
        raise api_error(409, "LMS_EXAM_UNAVAILABLE", "The exam is not published")
    try:
        user = await resolve_student(db, client, payload.user)
        assignment = await ensure_assignment(db, client, exam.id, user.id)
    except IntegrityError as exc:
        await db.rollback()
        raise api_error(
            409, "LMS_LAUNCH_CONFLICT", "A parallel launch is in progress, retry"
        ) from exc
    token = secrets.token_urlsafe(32)
    expires_at = utc_now() + timedelta(seconds=LAUNCH_TTL_SECONDS)
    db.add(
        LmsLaunch(
            client_id=client.id,
            token_hash=token_hash(token),
            user_id=user.id,
            assignment_id=assignment.id,
            exam_link_id=link.id,
            return_url=payload.return_url,
            expires_at=expires_at,
        )
    )
    attempts = [
        LmsAttemptOut(
            session_id=item.id,
            attempt_number=item.attempt_number,
            status=item.status,
            grading_status=item.grading_status,
        )
        for item in await db.scalars(
            select(ExamSession)
            .where(ExamSession.assignment_id == assignment.id)
            .order_by(ExamSession.attempt_number)
        )
    ]
    add_audit_log(
        db,
        request=request,
        action="lms.launch_issued",
        object_type="exam_assignment",
        organization_id=client.organization_id,
        actor_id=client.service_user_id,
        object_id=assignment.id,
        new_values={"client": client.name, "user_id": user.id, "exam_version": link.version},
    )
    user_id, assignment_id, exam_id, version = user.id, assignment.id, exam.id, link.version
    await db.commit()
    return LmsLaunchOut(
        launch_url=f"{launch_base_url(base_url)}/#lms_launch={token}",
        expires_at=expires_at,
        exam_id=exam_id,
        exam_version=version,
        assignment_id=assignment_id,
        user_id=user_id,
        attempts=attempts,
    )


async def redeem_launch(db: AsyncSession, token: str) -> tuple[LmsLaunch, User]:
    """Токен ссылки → пользователь; токен гасится (повторно не работает)."""
    launch = await db.scalar(
        select(LmsLaunch).where(LmsLaunch.token_hash == token_hash(token)).with_for_update()
    )
    invalid = api_error(401, "LMS_LAUNCH_INVALID", "The exam link is invalid or has expired")
    if launch is None or launch.used_at is not None or as_utc(launch.expires_at) <= utc_now():
        raise invalid
    client = await db.get(LmsClient, launch.client_id)
    user = await db.get(User, launch.user_id)
    if client is None or not client.is_active or user is None or user.status != UserStatus.ACTIVE:
        raise invalid
    # Роль и MFA — заново: за время жизни ссылки студенту могли выдать роль сотрудника или
    # включить второй фактор, а ссылка входит без пароля.
    if {role.code for role in user.roles} != {STUDENT_ROLE} or user.mfa_enabled_at is not None:
        raise invalid
    launch.used_at = utc_now()
    return launch, user


# ---------------------------------------------------------------------------- результаты


def _number(value: Decimal | float | None) -> float | None:
    return None if value is None else float(value)


def result_fingerprint(session: ExamSession) -> str:
    parts = [
        session.status,
        session.grading_status or "",
        str(_number(session.score_earned)),
        str(_number(session.score_possible)),
        as_utc(session.submitted_at).isoformat() if session.submitted_at else "",
        session.terminated_by or "",
        str(session.attempt_number),
    ]
    return hashlib.sha256("|".join(parts).encode()).hexdigest()


async def result_payload(
    db: AsyncSession, session: ExamSession, link: LmsExamLink, event: LmsResultEvent
) -> dict[str, Any]:
    finished = session.status in FINISHED_STATUSES
    external_user = await db.scalar(
        select(LmsUserLink.external_id).where(
            LmsUserLink.client_id == link.client_id, LmsUserLink.user_id == session.student_id
        )
    )
    student = await db.get(User, session.student_id)
    risk = await db.scalar(select(SessionRisk.score).where(SessionRisk.session_id == session.id))
    incidents = dict(
        (
            await db.execute(
                select(ProctoringIncident.status, func.count(ProctoringIncident.id))
                .where(ProctoringIncident.session_id == session.id)
                .group_by(ProctoringIncident.status)
            )
        ).all()
    )
    earned, possible = _number(session.score_earned), _number(session.score_possible)
    percent = round(earned / possible * 100, 2) if earned is not None and possible else None
    return {
        "event_id": event.event_id,
        # Возрастающий номер события (курсор pull): LMS отбрасывает события попытки старше
        # уже применённого — повтор доставки не перезапишет более новый итог.
        "sequence": event.id,
        "type": "attempt.finished" if finished else "attempt.reopened",
        "occurred_at": utc_now().isoformat(),
        "exam": {"external_id": link.external_id, "version": link.version, "exam_id": link.exam_id},
        "user": {
            "external_id": external_user,
            "user_id": session.student_id,
            "email": student.email if student else None,
        },
        "attempt": {
            "session_id": session.id,
            "attempt_number": session.attempt_number,
            "status": session.status,
            "grading_status": session.grading_status,
            "started_at": as_utc(session.started_at).isoformat() if session.started_at else None,
            "submitted_at": as_utc(session.submitted_at).isoformat()
            if session.submitted_at
            else None,
            "score_earned": earned,
            "score_possible": possible,
            "percent": percent,
            # Завершена проктором (человеком): LMS решает, засчитывать ли такую попытку.
            "terminated_by_proctor": session.terminated_by is not None,
            "termination_reason": session.termination_reason,
        },
        "proctoring": {
            "risk_score": _number(risk),
            "incidents": {str(key): int(value) for key, value in incidents.items()},
        },
    }


async def collect_result_events(db: AsyncSession, session_ids: list[str] | None = None) -> int:
    """Новое событие outbox для каждой попытки LMS-экзамена, итог которой изменился
    (``session_ids`` — только эти попытки)."""
    # Только студенты, которых запустила эта LMS (есть связь с её external_id): если персонал
    # назначил LMS-экзамен ещё и обычной группе, e-mail и баллы этих студентов (персональные
    # данные) во внешнюю систему не уходят.
    statement = (
        select(ExamSession, LmsExamLink)
        .join(LmsExamLink, LmsExamLink.exam_id == ExamSession.exam_id)
        .join(
            LmsUserLink,
            (LmsUserLink.client_id == LmsExamLink.client_id)
            & (LmsUserLink.user_id == ExamSession.student_id),
        )
    )
    if session_ids is not None:
        statement = statement.where(ExamSession.id.in_(session_ids))
    rows = (await db.execute(statement)).all()
    if not rows:
        return 0
    session_ids = [session.id for session, _ in rows]
    last_ids = (
        select(func.max(LmsResultEvent.id))
        .where(LmsResultEvent.session_id.in_(session_ids))
        .group_by(LmsResultEvent.session_id)
    )
    last_fingerprints = dict(
        (
            await db.execute(
                select(LmsResultEvent.session_id, LmsResultEvent.fingerprint).where(
                    LmsResultEvent.id.in_(last_ids)
                )
            )
        ).all()
    )
    created = 0
    for session, link in rows:
        fingerprint = result_fingerprint(session)
        previous = last_fingerprints.get(session.id)
        if previous == fingerprint:
            continue
        # Незавершённая попытка интересна LMS только как «переоткрытая» после отправленного итога.
        if session.status not in FINISHED_STATUSES and previous is None:
            continue
        event = LmsResultEvent(
            client_id=link.client_id,
            session_id=session.id,
            fingerprint=fingerprint,
            payload_json={},
            status=LmsDeliveryStatus.PENDING,
        )
        db.add(event)
        await db.flush()
        event.payload_json = await result_payload(db, session, link, event)
        created += 1
    await db.commit()
    return created


# Тесты подменяют транспорт httpx (без сети).
_transport: httpx.AsyncBaseTransport | None = None


def set_delivery_transport(transport: httpx.AsyncBaseTransport | None) -> None:
    global _transport
    _transport = transport


def next_attempt_delay(attempts: int) -> timedelta:
    index = min(attempts, len(DELIVERY_BACKOFF_MINUTES)) - 1
    return timedelta(minutes=DELIVERY_BACKOFF_MINUTES[max(index, 0)])


async def deliver_event(event: LmsResultEvent, client: LmsClient) -> str | None:
    """Отправка одного события; None — LMS приняла (2xx), иначе текст ошибки."""
    from app.integrations_api import ensure_endpoint_allowed_at_connect, pinned_target

    secret = decrypt_secret(client.secret_encrypted)
    url = client.callback_url
    if not secret or not url:
        return "client is not configured"
    body = json.dumps(event.payload_json, ensure_ascii=False, separators=(",", ":")).encode()
    parts = urlsplit(url)
    path = parts.path or "/"
    if parts.query:
        path = f"{path}?{parts.query}"
    headers = {
        **signed_headers(client.client_key, secret, "POST", path, body),
        "Content-Type": "application/json",
        "X-LMS-Event": event.event_id,
    }
    timeout = get_settings().lms_delivery_timeout_seconds
    try:
        addresses = await ensure_endpoint_allowed_at_connect(url)
        # Соединение — на проверенный адрес (без повторного DNS: защита от DNS rebinding).
        target, host_header, extensions = pinned_target(url, addresses[0])
        # Общий срок на весь запрос: тайм-аут httpx — на каждую операцию, и сервер, отдающий
        # ответ по байту, держал бы соединение с БД (и цикл worker'а) бесконечно.
        async with asyncio.timeout(timeout * 2):
            async with httpx.AsyncClient(
                timeout=timeout, transport=_transport, follow_redirects=False
            ) as http:
                response = await http.post(
                    target,
                    content=body,
                    headers={**headers, **host_header},
                    extensions=extensions,
                )
    except Exception as exc:  # noqa: BLE001 - сеть, DNS, TLS, SSRF-запрет: повторим позже
        return f"{type(exc).__name__}: {exc}"[:500]
    if 200 <= response.status_code < 300:
        return None
    return f"HTTP {response.status_code}"


async def deliver_due_events(db: AsyncSession, session_ids: list[str] | None = None) -> int:
    now = utc_now()
    only = (
        LmsResultEvent.session_id.in_(session_ids)
        if session_ids is not None
        else LmsResultEvent.id > 0
    )
    due = list(
        await db.scalars(
            select(LmsResultEvent)
            .join(LmsClient, LmsClient.id == LmsResultEvent.client_id)
            .where(
                only,
                LmsResultEvent.status == LmsDeliveryStatus.PENDING,
                LmsClient.is_active.is_(True),
                LmsClient.callback_url.is_not(None),
                (LmsResultEvent.next_attempt_at.is_(None))
                | (LmsResultEvent.next_attempt_at <= now),
            )
            .order_by(LmsResultEvent.id)
            .limit(DELIVERY_BATCH)
        )
    )
    delivered = 0
    clients: dict[str, LmsClient | None] = {}
    for event in due:
        if event.client_id not in clients:
            clients[event.client_id] = await db.get(LmsClient, event.client_id)
        client = clients[event.client_id]
        if client is None:
            continue
        error = await deliver_event(event, client)
        event.attempts += 1
        if error is None:
            event.status = LmsDeliveryStatus.DELIVERED
            event.delivered_at = utc_now()
            event.last_error = None
            delivered += 1
        else:
            event.last_error = error
            if event.attempts >= MAX_DELIVERY_ATTEMPTS:
                event.status = LmsDeliveryStatus.FAILED
            else:
                event.next_attempt_at = utc_now() + next_attempt_delay(event.attempts)
            logger.warning("LMS result delivery failed (event %s): %s", event.event_id, error)
        await db.commit()
    return delivered


async def push_session_result(session_id: str) -> None:
    """Итог попытки — в LMS сразу (после сдачи или завершения проктором), не дожидаясь цикла
    worker'а: событие outbox и его отправка. Сбой отправки не теряет итог — worker повторит."""
    try:
        async with get_session_factory()() as db:
            linked = await db.scalar(
                select(LmsExamLink.id)
                .join(ExamSession, ExamSession.exam_id == LmsExamLink.exam_id)
                .where(ExamSession.id == session_id)
            )
            if linked is None:
                return
            await collect_result_events(db, [session_id])
            await deliver_due_events(db, [session_id])
    except Exception:  # noqa: BLE001 - фоновая задача после ответа студенту
        logger.exception("Immediate LMS result push failed for session %s", session_id)


async def process_results(db: AsyncSession) -> int:
    """Задача worker'а: собрать новые события и отправить накопившиеся."""
    created = await collect_result_events(db)
    await deliver_due_events(db)
    return created

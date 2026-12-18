"""Ответы студента: автосохранение (PATCH) и загрузка файла ответа IMAGE_FILE (PUT).

Роутер подключается в ``app.session_api.router`` (единый модуль «сдача экзамена»).
"""

import hashlib
import logging
import re
from tempfile import SpooledTemporaryFile

from fastapi import APIRouter, Depends, Request, Response, status
from fastapi.concurrency import run_in_threadpool
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.audit import add_audit_log
from app.authz import owned_session
from app.broker import iso_z, publish_to_both
from app.config import get_settings
from app.db import get_db
from app.delivery_values import (
    ANSWER_FILE_TYPES,
    AnswerValueError,
    check_answer_value,
    check_file_value,
    file_value,
    safe_filename,
    signature_matches,
)
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.evidence_storage import EvidenceStorage, get_evidence_storage
from app.models import (
    AnswerRevision,
    ExamQuestion,
    ExamSession,
    MediaFile,
    MediaKind,
    MediaStatus,
    Question,
    QuestionType,
    StudentAnswer,
    uuid_str,
)
from app.processing_policy import require_server_media
from app.schemas import AnswerAutosaveRequest, AnswerResponse
from app.schemas_delivery import AnswerFileResponse
from app.session_rules import ensure_session_accepts_writes, resume_after_offline
from app.timeutils import utc_now

router = APIRouter(tags=["sessions"])
logger = logging.getLogger(__name__)

MAX_FILES_PER_QUESTION = 10
SPOOL_MEMORY_BYTES = 1024 * 1024
SHA256_PATTERN = re.compile(r"^[0-9a-f]{64}$")


async def session_question(db: AsyncSession, session: ExamSession, question_id: str) -> Question:
    """Вопрос этой попытки (с учётом случайной выборки), иначе 422 QUESTION_NOT_IN_SESSION."""
    selected = session.selected_question_ids
    question = None
    if not selected or question_id in selected:
        question = await db.scalar(
            select(Question)
            .join(ExamQuestion, ExamQuestion.question_id == Question.id)
            .options(selectinload(Question.options))
            .where(ExamQuestion.exam_id == session.exam_id, Question.id == question_id)
        )
    if question is None:
        raise api_error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "QUESTION_NOT_IN_SESSION",
            "Question is not part of this attempt",
        )
    return question


def invalid_answer(reason: str, question: Question) -> Exception:
    return api_error(
        status.HTTP_422_UNPROCESSABLE_CONTENT,
        "ANSWER_INVALID",
        "Answer value does not match the question type",
        reason=reason,
        question_type=str(question.question_type),
    )


@router.patch("/sessions/{session_id}/answers", response_model=AnswerResponse)
async def autosave_answer(
    session_id: str,
    payload: AnswerAutosaveRequest,
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
) -> AnswerResponse:
    session = await owned_session(db, session_id, principal, lock=True)
    # Повтор с тем же ключом возвращает сохранённый результат даже после дедлайна или
    # завершения: ответ был принят вовремя, потерялся только ответ сервера.
    existing_revision = await db.scalar(
        select(AnswerRevision).where(
            AnswerRevision.session_id == session.id,
            AnswerRevision.idempotency_key == payload.idempotency_key,
        )
    )
    if existing_revision:
        if (
            existing_revision.question_id != payload.question_id
            or existing_revision.value_json != payload.value
        ):
            raise api_error(
                status.HTTP_409_CONFLICT,
                "IDEMPOTENCY_KEY_REUSED",
                "Idempotency key was already used for another answer",
            )
        return AnswerResponse(
            question_id=existing_revision.question_id,
            value=existing_revision.value_json,
            version=existing_revision.version,
            server_timestamp=existing_revision.server_timestamp,
        )
    resumed = await resume_after_offline(db, session)
    ensure_session_accepts_writes(session, "Session is not writable")
    question = await session_question(db, session, payload.question_id)
    try:
        file_id = check_answer_value(question, payload.value)
        if file_id is not None:
            media = await db.get(MediaFile, file_id)
            check_file_value(payload.value, media, session_id=session.id, question_id=question.id)
    except AnswerValueError as exc:
        raise invalid_answer(exc.reason, question) from None
    # Строка сессии заблокирована: параллельные записи этой сессии сериализованы, отдельная
    # блокировка строки ответа не нужна (и давала gap-блокировки при первом ответе).
    answer = await db.scalar(
        select(StudentAnswer).where(
            StudentAnswer.session_id == session.id,
            StudentAnswer.question_id == question.id,
        )
    )
    current_version = answer.version if answer else 0
    if payload.expected_version != current_version:
        raise api_error(
            status.HTTP_409_CONFLICT,
            "ANSWER_VERSION_CONFLICT",
            "Answer was changed elsewhere",
            current_version=current_version,
        )
    next_version = current_version + 1
    server_timestamp = utc_now()
    if answer is None:
        db.add(
            StudentAnswer(
                session_id=session.id,
                question_id=question.id,
                value_json=payload.value,
                version=next_version,
                server_timestamp=server_timestamp,
            )
        )
    else:
        answer.value_json = payload.value
        answer.version = next_version
        answer.server_timestamp = server_timestamp
    db.add(
        AnswerRevision(
            session_id=session.id,
            question_id=question.id,
            value_json=payload.value,
            version=next_version,
            idempotency_key=payload.idempotency_key,
            client_timestamp=payload.client_timestamp,
            server_timestamp=server_timestamp,
        )
    )
    # Автосохранение — признак живого клиента: worker не переводит сессию в TEMP_OFFLINE.
    session.last_heartbeat_at = server_timestamp
    try:
        await db.commit()
    except IntegrityError as exc:
        await db.rollback()
        raise api_error(
            status.HTTP_409_CONFLICT,
            "ANSWER_VERSION_CONFLICT",
            "Answer was changed elsewhere",
            current_version=current_version,
        ) from exc
    if resumed is not None:
        # Возврат после офлайна: проктор видит IN_PROGRESS, студент — новый дедлайн (PAUSE).
        await publish_to_both(
            session.id,
            "session.status",
            {"status": str(session.status), "server_deadline": iso_z(session.server_deadline)},
        )
    return AnswerResponse(
        question_id=payload.question_id,
        value=payload.value,
        version=next_version,
        server_timestamp=server_timestamp,
    )


def remove_quietly(storage: EvidenceStorage, object_key: str) -> None:
    try:
        storage.remove(object_key)
    except Exception:  # noqa: BLE001 - очистка best effort, объект подберёт lifecycle
        logger.warning("answer file cleanup failed")


def declared_length(request: Request, limit: int) -> int:
    try:
        length = int(request.headers.get("content-length", ""))
    except ValueError:
        raise api_error(
            status.HTTP_411_LENGTH_REQUIRED,
            "ANSWER_FILE_LENGTH_REQUIRED",
            "Content-Length is required",
        ) from None
    if length <= 0:
        raise api_error(
            status.HTTP_422_UNPROCESSABLE_CONTENT, "ANSWER_FILE_EMPTY", "Answer file is empty"
        )
    if length > limit:
        raise api_error(
            status.HTTP_413_CONTENT_TOO_LARGE,
            "ANSWER_FILE_TOO_LARGE",
            "Answer file exceeds the size limit",
            max_bytes=limit,
        )
    return length


@router.put(
    "/sessions/{session_id}/answers/{question_id}/file",
    response_model=AnswerFileResponse,
    status_code=status.HTTP_201_CREATED,
)
async def upload_answer_file(
    session_id: str,
    question_id: str,
    request: Request,
    response: Response,
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
    storage: EvidenceStorage = Depends(get_evidence_storage),
) -> AnswerFileResponse:
    """Файл ответа IMAGE_FILE. Тело читается до блокировки сессии и открытия транзакции."""
    require_server_media(await owned_session(db, session_id, principal))
    settings = get_settings()
    organization_id, user_id = principal.organization_id, principal.user.id
    media_type = request.headers.get("content-type", "").split(";")[0].strip().lower()
    if media_type not in ANSWER_FILE_TYPES:
        raise api_error(
            status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            "ANSWER_FILE_TYPE_UNSUPPORTED",
            "Answer file must be PNG, JPEG, WebP or PDF",
            allowed=sorted(ANSWER_FILE_TYPES),
        )
    max_bytes = settings.answer_file_max_bytes
    length = declared_length(request, max_bytes)
    declared_sha = request.headers.get("x-content-sha256", "").strip().lower()
    if declared_sha and not SHA256_PATTERN.match(declared_sha):
        raise api_error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "ANSWER_FILE_INTEGRITY",
            "X-Content-Sha256 must be a hex SHA-256 digest",
        )
    extension = ANSWER_FILE_TYPES[media_type][0]
    filename = safe_filename(request.headers.get("x-filename"), extension)

    # Короткая проверка без блокировки; commit отпускает соединение на время загрузки тела.
    session = await owned_session(db, session_id, principal)
    ensure_session_accepts_writes(session, "Session is not accepting answer files")
    question = await session_question(db, session, question_id)
    if question.question_type != QuestionType.IMAGE_FILE:
        raise invalid_answer("not_a_file_question", question)
    exam_id = session.exam_id
    await db.commit()

    file_id = uuid_str()
    now = utc_now()
    object_key = (
        f"tenant/{organization_id}/exam/{exam_id}/session/{session_id}/"
        f"{now:%Y/%m/%d}/answers/{question_id}/{file_id}.{extension}"
    )
    digest = hashlib.sha256()
    received = 0
    head = b""
    with SpooledTemporaryFile(max_size=SPOOL_MEMORY_BYTES) as spool:
        async for chunk in request.stream():
            received += len(chunk)
            if received > length:
                raise api_error(
                    status.HTTP_413_CONTENT_TOO_LARGE,
                    "ANSWER_FILE_TOO_LARGE",
                    "Answer file exceeds the declared size",
                    max_bytes=max_bytes,
                )
            if len(head) < 16:
                head += chunk[: 16 - len(head)]
            digest.update(chunk)
            spool.write(chunk)
        sha256 = digest.hexdigest()
        if received != length or (declared_sha and declared_sha != sha256):
            raise api_error(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                "ANSWER_FILE_INTEGRITY",
                "Answer file integrity check failed",
            )
        if not signature_matches(media_type, head):
            raise api_error(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                "ANSWER_FILE_SIGNATURE_MISMATCH",
                "File content does not match its type",
            )
        # Повтор той же загрузки (потерянный ответ сервера) возвращает уже сохранённый файл.
        duplicate = await db.scalar(
            select(MediaFile).where(
                MediaFile.session_id == session_id,
                MediaFile.question_id == question_id,
                MediaFile.kind == MediaKind.ANSWER_FILE,
                MediaFile.status == MediaStatus.AVAILABLE,
                MediaFile.deleted_at.is_(None),
                MediaFile.sha256 == sha256,
                MediaFile.size_bytes == received,
                MediaFile.media_type == media_type,
            )
        )
        if duplicate is not None:
            existing = file_value(duplicate)
            await db.commit()
            response.status_code = status.HTTP_200_OK
            return AnswerFileResponse(**existing)
        await db.commit()
        spool.seek(0)
        await run_in_threadpool(storage.put, object_key, spool, received, media_type)

    try:
        session = await owned_session(db, session_id, principal, lock=True)
        resumed = await resume_after_offline(db, session)
        ensure_session_accepts_writes(session, "Session is not accepting answer files")
        stored = await db.scalar(
            select(func.count(MediaFile.id)).where(
                MediaFile.session_id == session_id,
                MediaFile.question_id == question_id,
                MediaFile.kind == MediaKind.ANSWER_FILE,
            )
        )
        if int(stored or 0) >= MAX_FILES_PER_QUESTION:
            raise api_error(
                status.HTTP_409_CONFLICT,
                "ANSWER_FILE_LIMIT",
                "Too many files for this question",
                limit=MAX_FILES_PER_QUESTION,
            )
        db.add(
            MediaFile(
                id=file_id,
                organization_id=organization_id,
                kind=MediaKind.ANSWER_FILE,
                status=MediaStatus.AVAILABLE,
                object_key=object_key,
                media_type=media_type,
                filename=filename,
                size_bytes=received,
                sha256=sha256,
                uploaded_by=user_id,
                question_id=question_id,
                session_id=session_id,
            )
        )
        add_audit_log(
            db,
            request=request,
            action="session.answer_file_uploaded",
            object_type="exam_session",
            organization_id=organization_id,
            actor_id=user_id,
            object_id=session_id,
            new_values={
                "question_id": question_id,
                "file_id": file_id,
                "media_type": media_type,
                "size_bytes": received,
                "sha256": sha256,
            },
        )
        await db.commit()
    except Exception:
        await db.rollback()
        await run_in_threadpool(remove_quietly, storage, object_key)
        raise
    if resumed is not None:
        await publish_to_both(
            session_id,
            "session.status",
            {"status": str(session.status), "server_deadline": iso_z(session.server_deadline)},
        )
    return AnswerFileResponse(
        file_id=file_id, name=filename, size=received, type=media_type, sha256=sha256
    )

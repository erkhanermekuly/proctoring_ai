"""Как подтверждена личность в попытке: одно представление для трёх профилей (ADR-013, HYB-05).

Итог проверки хранится в разных местах: снимок и решение по нему — ``IdentityCheck``
(``SERVER_ASSISTED``), допуск локальных профилей — ``LocalIdentityConfirmation``. Монитор, разбор,
отчёт и помощник проктора (A05/A06/A11) читают их только отсюда, чтобы не расходиться.

Источник говорит, кто подтвердил личность, и не является выводом о нарушении:

- ``SERVER_VERIFIED`` — сервер сравнил лицо с эталоном 1:1;
- ``LOCAL_DEVICE_VERIFIED`` — сверка прошла на зарегистрированном устройстве, сервер проверил
  подпись устройства, но не лицо;
- ``IN_PERSON_VERIFIED`` — сотрудник лично сверил документ;
- ``REVIEWER_VERIFIED`` — проверяющий подтвердил снимок (не личная встреча);
- ``REJECTED`` — проверяющий отклонил снимок;
- ``MANUAL_REVIEW`` — проверка была и ждёт решения сотрудника;
- ``UNAVAILABLE`` — подтверждения нет.

Эталон, признаки, проба, сходство и причины отказа модели сюда не попадают.
"""

from collections.abc import Iterable
from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.identity_rules import VISIBLE_STATUSES
from app.models import (
    ExamSession,
    HybridIdentityAttempt,
    IdentityCheck,
    IdentityCheckStatus,
    LocalIdentityConfirmation,
    ProctoringEvent,
)
from app.processing_policy import (
    HYBRID_IDENTITY,
    SERVER_ASSISTED,
    attempt_profile,
    local_processing,
)

IdentitySource = Literal[
    "SERVER_VERIFIED",
    "LOCAL_DEVICE_VERIFIED",
    "IN_PERSON_VERIFIED",
    "REVIEWER_VERIFIED",
    "REJECTED",
    "MANUAL_REVIEW",
    "UNAVAILABLE",
]
# Способы допуска локальных профилей. Повторная сверка документа во время экзамена — отдельная
# запись: она не допускает попытку и не меняет способ, которым личность подтвердили до старта.
ADMISSION_SOURCES: dict[str, IdentitySource] = {
    "SERVER_1TO1": "SERVER_VERIFIED",
    "LOCAL_DEVICE": "LOCAL_DEVICE_VERIFIED",
    "IN_PERSON": "IN_PERSON_VERIFIED",
}
DOCUMENT_RECHECK = "DOCUMENT_RECHECK"
# Допуск, срок которого истёк до старта: не допускает и не считается подтверждением личности.
ADMISSION_EXPIRED = "ADMISSION_EXPIRED"
CONTINUITY_LOST_EVENT = "IDENTITY_UNAVAILABLE"
UNCONFIRMED = frozenset({"MANUAL_REVIEW", "UNAVAILABLE"})


class IdentitySummary(BaseModel):
    """Способ и время подтверждения личности, без биометрии и подробностей модели."""

    source: IdentitySource
    # Когда принято решение; None — решения нет.
    verified_at: datetime | None = None
    # Обязательна ли проверка по замороженной политике попытки.
    required: bool
    # HYBRID_IDENTITY: последняя повторная сверка документа сотрудником во время экзамена.
    rechecked_at: datetime | None = None
    # HYBRID_IDENTITY: сверка на устройстве прервалась, и документ после этого не сверяли.
    continuity_lost_at: datetime | None = None
    # Прежнее поле identity_status монитора и отчётов: CAPTURED, VERIFIED, REJECTED или None.
    status: str | None = None

    @property
    def unconfirmed(self) -> bool:
        return self.required and self.source in UNCONFIRMED


def _photo_source(row: Any) -> tuple[IdentitySource, datetime | None]:
    match = (row.details_json or {}).get("face_match")
    decision = match.get("decision") if isinstance(match, dict) else None
    if row.status == IdentityCheckStatus.REJECTED:
        return "REJECTED", row.reviewed_at
    if row.status == IdentityCheckStatus.VERIFIED:
        if row.reviewed_by:
            return "REVIEWER_VERIFIED", row.reviewed_at
        if decision == "MATCH":
            return "SERVER_VERIFIED", row.reviewed_at
    return "MANUAL_REVIEW", None


async def _photo_summaries(
    db: AsyncSession, sessions: list[ExamSession]
) -> dict[str, IdentitySummary]:
    # Срок хранения относится к файлу снимка: решение остаётся и после его удаления.
    rows = await db.execute(
        select(
            IdentityCheck.session_id,
            IdentityCheck.status,
            IdentityCheck.reviewed_by,
            IdentityCheck.reviewed_at,
            IdentityCheck.details_json,
        )
        .where(
            IdentityCheck.session_id.in_([item.id for item in sessions]),
            IdentityCheck.status.in_(VISIBLE_STATUSES),
        )
        .order_by(IdentityCheck.created_at)
    )
    # Последний снимок определяет итог (после REJECTED возможна пересъёмка).
    latest = {row.session_id: row for row in rows}
    result = {}
    for session in sessions:
        required = _required(session)
        row = latest.get(session.id)
        if row is None:
            result[session.id] = IdentitySummary(source="UNAVAILABLE", required=required)
            continue
        source, at = _photo_source(row)
        result[session.id] = IdentitySummary(
            source=source, verified_at=at, required=required, status=str(row.status)
        )
    return result


async def _latest_by_session(db: AsyncSession, column: Any, *where: Any) -> dict[str, datetime]:
    model = column.class_
    rows = await db.execute(
        select(model.session_id, func.max(column)).where(*where).group_by(model.session_id)
    )
    return {session_id: at for session_id, at in rows}


async def _local_summaries(
    db: AsyncSession, sessions: list[ExamSession]
) -> dict[str, IdentitySummary]:
    ids = [item.id for item in sessions]
    admitted: dict[str, tuple[IdentitySource, datetime]] = {}
    rechecked: dict[str, datetime] = {}
    for session_id, method, at in await db.execute(
        select(
            LocalIdentityConfirmation.session_id,
            LocalIdentityConfirmation.method,
            LocalIdentityConfirmation.created_at,
        )
        .where(LocalIdentityConfirmation.session_id.in_(ids))
        .order_by(LocalIdentityConfirmation.created_at)
    ):
        if method == DOCUMENT_RECHECK:
            rechecked[session_id] = at
        elif method in ADMISSION_SOURCES:
            admitted[session_id] = (ADMISSION_SOURCES[method], at)
    hybrid = [item.id for item in sessions if attempt_profile(item) == HYBRID_IDENTITY]
    lost: dict[str, datetime] = {}
    waiting: set[str] = set()
    if hybrid:
        lost = await _latest_by_session(
            db,
            ProctoringEvent.started_at,
            ProctoringEvent.session_id.in_(hybrid),
            ProctoringEvent.event_type == CONTINUITY_LOST_EVENT,
        )
        waiting = set(
            await db.scalars(
                select(HybridIdentityAttempt.session_id).where(
                    HybridIdentityAttempt.session_id.in_(hybrid),
                    HybridIdentityAttempt.outcome == "MANUAL_REVIEW",
                )
            )
        )
    result = {}
    for session in sessions:
        source, at = admitted.get(session.id, (None, None))
        lost_at, checked_at = lost.get(session.id), rechecked.get(session.id)
        if lost_at and checked_at and checked_at >= lost_at:
            lost_at = None
        result[session.id] = IdentitySummary(
            source=source or ("MANUAL_REVIEW" if session.id in waiting else "UNAVAILABLE"),
            verified_at=at,
            required=_required(session),
            rechecked_at=checked_at,
            continuity_lost_at=lost_at,
            status="VERIFIED" if source else None,
        )
    return result


def _required(session: ExamSession) -> bool:
    # HYBRID_IDENTITY допускает только по решению о личности, даже если снимок политики повреждён.
    return attempt_profile(session) == HYBRID_IDENTITY or bool(
        (session.policy_snapshot or {}).get("requires_identity_check")
    )


async def identity_summaries(
    db: AsyncSession, sessions: Iterable[ExamSession]
) -> dict[str, IdentitySummary]:
    """Итоги для страницы попыток: число запросов не зависит от числа попыток."""
    sessions = list(sessions)
    result = {
        # Неизвестный профиль закрывает медиа и ничего не подтверждает.
        item.id: IdentitySummary(source="UNAVAILABLE", required=True)
        for item in sessions
    }
    photo = [item for item in sessions if attempt_profile(item) == SERVER_ASSISTED]
    local = [item for item in sessions if local_processing(attempt_profile(item))]
    if photo:
        result.update(await _photo_summaries(db, photo))
    if local:
        result.update(await _local_summaries(db, local))
    return result


async def identity_summary(db: AsyncSession, session: ExamSession) -> IdentitySummary:
    return (await identity_summaries(db, [session]))[session.id]

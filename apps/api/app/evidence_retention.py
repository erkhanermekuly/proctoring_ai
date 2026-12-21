"""Retention: удаление устаревших evidence и снимков личности с учётом legal hold.

Правила удержания evidence (по сессии); retention_days политики — это и срок хранения записи,
и окно подачи апелляции:
- инцидент APPEALED (апелляция на рассмотрении) — хранится, пока спор не решён;
- CONFIRMED — ещё retention_days после решения проверяющего (окно апелляции), затем запись
  удаляется, а апелляция больше не принимается (appeals_api.appeal_window);
- RESOLVED с решением UPHELD — ещё retention_days после решения комиссии;
- решения OVERTURNED/REJECTED удержание снимают (обычный срок).
Снимки личности (биометрия) удерживаются только на время рассмотрения апелляции.
Объект удаляется из хранилища независимо от статуса строки (PENDING тоже): объект мог быть
записан, а подтверждение загрузки — нет. Зависшие PENDING-строки чистятся отдельно.
"""

import asyncio
import logging
from datetime import datetime, timedelta

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.evidence_storage import EvidenceStorage
from app.identity_rules import IDENTITY_PENDING
from app.models import (
    Appeal,
    AppealStatus,
    EvidenceArtifact,
    EvidenceStatus,
    ExamSession,
    FaceReference,
    FaceReferenceStatus,
    IdentityCheck,
    IncidentReview,
    IncidentStatus,
    ProctoringIncident,
)
from app.session_rules import snapshot_retention_days
from app.timeutils import as_utc, utc_now

logger = logging.getLogger(__name__)
BATCH_SIZE = 500
STALE_PENDING_EVIDENCE = timedelta(hours=24)
STALE_PENDING_IDENTITY = timedelta(hours=1)
INDEFINITE_HOLD_STATUSES = (IncidentStatus.APPEALED,)
IDENTITY_HOLD_RECHECK = timedelta(days=1)


def held_sessions_query():  # noqa: ANN201
    return select(ProctoringIncident.session_id).where(
        ProctoringIncident.status.in_([str(item) for item in INDEFINITE_HOLD_STATUSES])
    )


def appeal_window_end(session: ExamSession, incident: ProctoringIncident) -> datetime:
    """До какого момента подтверждённый инцидент можно обжаловать (решение + retention_days)."""
    return as_utc(incident.updated_at) + timedelta(days=snapshot_retention_days(session))


async def hold_until(db: AsyncSession, session_ids: set[str]) -> dict[str, datetime]:
    """Срочное удержание по сессии: CONFIRMED — до конца окна апелляции, UPHELD — ещё
    retention_days после решения комиссии (берётся самое позднее)."""
    if not session_ids:
        return {}
    until: dict[str, datetime] = {}
    confirmed = list(
        await db.scalars(
            select(ProctoringIncident).where(
                ProctoringIncident.session_id.in_(session_ids),
                ProctoringIncident.status == IncidentStatus.CONFIRMED,
            )
        )
    )
    if confirmed:
        confirmed_sessions = {
            session.id: session
            for session in await db.scalars(
                select(ExamSession).where(
                    ExamSession.id.in_({incident.session_id for incident in confirmed})
                )
            )
        }
        for incident in confirmed:
            session = confirmed_sessions.get(incident.session_id)
            if session is None:
                continue
            hold = appeal_window_end(session, incident)
            until[incident.session_id] = max(until.get(incident.session_id, hold), hold)
    resolved = dict(
        (
            await db.execute(
                select(ProctoringIncident.id, ProctoringIncident.session_id).where(
                    ProctoringIncident.session_id.in_(session_ids),
                    ProctoringIncident.status == IncidentStatus.RESOLVED,
                )
            )
        ).all()
    )
    if not resolved:
        return until
    decided: dict[str, tuple[str, datetime | None]] = {
        incident_id: (status, resolved_at)
        for incident_id, status, resolved_at in (
            await db.execute(
                select(Appeal.incident_id, Appeal.status, Appeal.resolved_at).where(
                    Appeal.incident_id.in_(list(resolved))
                )
            )
        ).all()
    }
    # Решения до появления таблицы appeals — в incident_reviews.
    for incident_id, created_at in (
        await db.execute(
            select(IncidentReview.incident_id, IncidentReview.created_at).where(
                IncidentReview.incident_id.in_([item for item in resolved if item not in decided]),
                IncidentReview.decision == AppealStatus.UPHELD,
            )
        )
    ).all():
        decided[incident_id] = (AppealStatus.UPHELD, created_at)
    sessions = {
        session.id: session
        for session in await db.scalars(
            select(ExamSession).where(ExamSession.id.in_(set(resolved.values())))
        )
    }
    for incident_id, session_id in resolved.items():
        status, resolved_at = decided.get(incident_id, (None, None))
        if status != AppealStatus.UPHELD or resolved_at is None or session_id not in sessions:
            continue
        hold = as_utc(resolved_at) + timedelta(days=snapshot_retention_days(sessions[session_id]))
        until[session_id] = max(until.get(session_id, hold), hold)
    return until


async def _remove(storage: EvidenceStorage, object_key: str) -> bool:
    try:
        await asyncio.to_thread(storage.remove, object_key)
        return True
    except Exception:  # noqa: BLE001 - одна ошибка хранилища не должна остановить пачку
        logger.exception("Failed to remove stored object")
        return False


async def purge_expired_evidence(db: AsyncSession, storage: EvidenceStorage) -> int:
    now = utc_now()
    artifacts = list(
        await db.scalars(
            select(EvidenceArtifact)
            .where(
                EvidenceArtifact.status.in_([EvidenceStatus.PENDING, EvidenceStatus.AVAILABLE]),
                EvidenceArtifact.expires_at <= now,
                # Бессрочное удержание исключается в SQL: иначе удерживаемые строки занимали
                # бы всю пачку и retention остальных никогда бы не наступал.
                EvidenceArtifact.session_id.not_in(held_sessions_query()),
            )
            .order_by(EvidenceArtifact.expires_at)
            .limit(BATCH_SIZE)
        )
    )
    holds = await hold_until(db, {artifact.session_id for artifact in artifacts})
    removed = 0
    for artifact in artifacts:
        hold = holds.get(artifact.session_id)
        if hold is not None and hold > now:
            artifact.expires_at = hold
            continue
        if not await _remove(storage, artifact.object_key):
            continue
        artifact.status = EvidenceStatus.DELETED
        artifact.deleted_at = now
        removed += 1
    await db.commit()
    return removed


async def purge_stale_pending_evidence(db: AsyncSession, storage: EvidenceStorage) -> int:
    """Регистрация без загрузки (или загрузка без подтверждения) дольше суток."""
    now = utc_now()
    artifacts = list(
        await db.scalars(
            select(EvidenceArtifact)
            .where(
                EvidenceArtifact.status == EvidenceStatus.PENDING,
                EvidenceArtifact.created_at < now - STALE_PENDING_EVIDENCE,
            )
            .limit(BATCH_SIZE)
        )
    )
    removed = 0
    for artifact in artifacts:
        if not await _remove(storage, artifact.object_key):
            continue
        artifact.status = EvidenceStatus.DELETED
        artifact.deleted_at = now
        removed += 1
    await db.commit()
    return removed


async def purge_expired_identity_checks(db: AsyncSession, storage: EvidenceStorage) -> int:
    now = utc_now()
    checks = list(
        await db.scalars(
            select(IdentityCheck)
            .where(IdentityCheck.deleted_at.is_(None), IdentityCheck.expires_at <= now)
            .order_by(IdentityCheck.expires_at)
            .limit(BATCH_SIZE)
        )
    )
    session_ids = {check.session_id for check in checks}
    appealed = (
        set(
            await db.scalars(
                select(ProctoringIncident.session_id).where(
                    ProctoringIncident.session_id.in_(session_ids),
                    ProctoringIncident.status == IncidentStatus.APPEALED,
                )
            )
        )
        if session_ids
        else set()
    )
    removed = 0
    for check in checks:
        if check.session_id in appealed:
            # Биометрия нужна комиссии, пока апелляция не рассмотрена; проверка — раз в сутки.
            check.expires_at = now + IDENTITY_HOLD_RECHECK
            continue
        if not await _remove(storage, check.object_key):
            continue
        check.deleted_at = now
        removed += 1
    await db.commit()
    return removed


async def purge_stale_pending_identity(db: AsyncSession, storage: EvidenceStorage) -> int:
    """Снимки, загрузка которых не завершилась (объект мог быть записан без подтверждения)."""
    now = utc_now()
    checks = list(
        await db.scalars(
            select(IdentityCheck)
            .where(
                IdentityCheck.status == IDENTITY_PENDING,
                IdentityCheck.deleted_at.is_(None),
                IdentityCheck.created_at < now - STALE_PENDING_IDENTITY,
            )
            .limit(BATCH_SIZE)
        )
    )
    removed = 0
    for check in checks:
        if not await _remove(storage, check.object_key):
            continue
        check.deleted_at = now
        removed += 1
    await db.commit()
    return removed


async def purge_stale_pending_face_references(db: AsyncSession, storage: EvidenceStorage) -> int:
    """Эталоны лица, загрузка которых не завершилась: объект удаляется, строка — REVOKED."""
    now = utc_now()
    references = list(
        await db.scalars(
            select(FaceReference)
            .where(
                FaceReference.status == FaceReferenceStatus.PENDING,
                FaceReference.created_at < now - STALE_PENDING_IDENTITY,
            )
            .limit(BATCH_SIZE)
        )
    )
    removed = 0
    for reference in references:
        if reference.object_key and not await _remove(storage, reference.object_key):
            continue
        reference.status = FaceReferenceStatus.REVOKED
        reference.revoked_at = now
        reference.embedding_encrypted = None
        removed += 1
    await db.commit()
    return removed

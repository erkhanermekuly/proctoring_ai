"""Фоновые задачи: offline-сессии, автозавершение, offline-политика, закрытие окна, retention.

Запуск: ``python -m app.maintenance --loop --interval 60`` (сервис ``worker`` в compose)
или однократно без ``--loop``. Все действия фиксируются в аудите как системные.

Устойчивость: идентификаторы выбираются без блокировок, затем каждая сессия обрабатывается
в своей короткой транзакции (блокировка одной строки по PK, оценивание — в savepoint), а
каждая задача — в своём try: одна «отравленная» сессия или сбой хранилища не останавливает
остальную работу. После каждого цикла время пишется в WORKER_HEARTBEAT_FILE (healthcheck).
"""

import argparse
import asyncio
import logging
import os
import time
from collections.abc import Awaitable, Callable
from datetime import datetime, timedelta
from pathlib import Path

from sqlalchemy import and_, func, not_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.broker import iso_z, publish_session_event, publish_to_both
from app.config import get_settings
from app.db import engine, get_session_factory
from app.evidence_retention import (
    purge_expired_evidence,
    purge_expired_identity_checks,
    purge_stale_pending_evidence,
    purge_stale_pending_face_references,
    purge_stale_pending_identity,
)
from app.evidence_storage import EvidenceStorage, get_evidence_storage
from app.grading import grade_session
from app.lms_service import process_results as lms_process_results
from app.metrics import record_worker_cycle
from app.models import ACTIVE_SESSION_STATUSES, Exam, ExamSession, SessionStatus
from app.redis_client import close_redis
from app.session_finalize import grade_safely
from app.session_rules import (
    HEARTBEAT_OFFLINE_AFTER_SECONDS,
    snapshot_extra_minutes,
    snapshot_window_end,
    time_paused,
)
from app.timeutils import as_utc, utc_now
from app.token_retention import purge_expired_refresh_tokens

logger = logging.getLogger("app.maintenance")
HEARTBEAT_FILE_ENV = "WORKER_HEARTBEAT_FILE"
DEFAULT_HEARTBEAT_FILE = "/tmp/worker-heartbeat"  # noqa: S108 - путь контракта healthcheck
FINALIZE_BATCH = 500
PRE_START_STATUSES = (
    SessionStatus.CREATED,
    SessionStatus.SYSTEM_CHECK,
    SessionStatus.IDENTITY_CHECK,
    SessionStatus.READY,
)
WINDOW_CLOSED = "WINDOW_CLOSED"
OFFLINE_POLICY = "OFFLINE_POLICY"


def _status_payload(status: str, deadline: datetime | None) -> dict[str, str | None]:
    return {"status": status, "server_deadline": iso_z(deadline)}


async def mark_offline_sessions(db: AsyncSession) -> int:
    """IN_PROGRESS без heartbeat дольше порога → TEMP_OFFLINE (техническое состояние).

    UPDATE условный: heartbeat, пришедший после выборки, не затирается.
    """
    threshold = utc_now() - timedelta(seconds=HEARTBEAT_OFFLINE_AFTER_SECONDS)
    candidates = list(
        await db.scalars(
            select(ExamSession.id).where(
                ExamSession.status == SessionStatus.IN_PROGRESS,
                ExamSession.last_heartbeat_at.is_not(None),
                ExamSession.last_heartbeat_at < threshold,
            )
        )
    )
    await db.commit()
    marked: list[tuple[str, str, datetime | None]] = []
    for session_id in candidates:
        result = await db.execute(
            update(ExamSession)
            .where(
                ExamSession.id == session_id,
                ExamSession.status == SessionStatus.IN_PROGRESS,
                ExamSession.last_heartbeat_at < threshold,
            )
            .values(status=SessionStatus.TEMP_OFFLINE)
            .execution_options(synchronize_session=False)
        )
        if result.rowcount != 1:
            await db.rollback()
            continue
        organization_id, deadline = (
            await db.execute(
                select(ExamSession.organization_id, ExamSession.server_deadline).where(
                    ExamSession.id == session_id
                )
            )
        ).one()
        add_audit_log(
            db,
            request=None,
            action="session.temp_offline",
            object_type="exam_session",
            organization_id=organization_id,
            object_id=session_id,
            new_values={"status": SessionStatus.TEMP_OFFLINE, "reason": "heartbeat_timeout"},
        )
        await db.commit()
        marked.append((session_id, organization_id, deadline))
    for session_id, _, deadline in marked:
        await publish_session_event(
            session_id,
            "session.status",
            _status_payload(SessionStatus.TEMP_OFFLINE, deadline),
            audience="review",
        )
    return len(marked)


async def _finalize_one(
    db: AsyncSession, session_id: str, cutoff: datetime
) -> datetime | None | bool:
    session = await db.scalar(
        select(ExamSession)
        .where(
            ExamSession.id == session_id,
            ExamSession.status.in_([str(item) for item in ACTIVE_SESSION_STATUSES]),
            ExamSession.server_deadline < cutoff,
        )
        .with_for_update(skip_locked=True)
    )
    if session is None:
        await db.rollback()
        return False
    if time_paused(session):
        # Попытка ушла офлайн после выборки (другая реплика worker'а): при PAUSE её время
        # стоит, закрывается она только после окна экзамена.
        ends_at = await db.scalar(select(Exam.ends_at).where(Exam.id == session.exam_id))
        window_end = snapshot_window_end(session, ends_at) + timedelta(
            minutes=snapshot_extra_minutes(session)
        )
        if window_end >= cutoff:
            await db.rollback()
            return False
    session.status = SessionStatus.SUBMITTING
    session.submitted_at = session.server_deadline
    # grade_session берётся из пространства имён модуля (подменяется в тестах блокировок).
    graded = await grade_safely(db, session, grader=grade_session)
    session.status = SessionStatus.COMPLETED
    deadline = session.server_deadline
    add_audit_log(
        db,
        request=None,
        action="session.auto_submitted",
        object_type="exam_session",
        organization_id=session.organization_id,
        actor_id=None,
        object_id=session_id,
        new_values={
            "status": SessionStatus.COMPLETED,
            "reason": "deadline",
            "auto_graded": graded,
            "score_earned": _number(session.score_earned),
            "score_possible": _number(session.score_possible),
        },
    )
    await db.commit()
    return deadline


def _number(value: object) -> float | None:
    return float(value) if value is not None else None  # type: ignore[arg-type]


def _paused_offline():  # noqa: ANN202 - SQL-выражение
    """Офлайн-попытка с политикой PAUSE: её время не идёт, дедлайн продлится при возврате."""
    action = func.coalesce(ExamSession.policy_snapshot["offline_action"].as_string(), "")
    return and_(ExamSession.status == SessionStatus.TEMP_OFFLINE, action == "PAUSE")


async def _paused_after_window(db: AsyncSession, cutoff: datetime) -> list[str]:
    """Приостановленные офлайн-попытки, окно экзамена которых (+ доп. время) закрылось."""
    rows = (
        await db.execute(
            select(ExamSession, Exam.ends_at)
            .join(Exam, Exam.id == ExamSession.exam_id)
            .where(_paused_offline(), Exam.ends_at < cutoff)
            .limit(FINALIZE_BATCH)
        )
    ).all()
    # Личный срок повторного доступа и доп. время берутся из снимка политики попытки.
    return [
        session.id
        for session, ends_at in rows
        if snapshot_window_end(session, ends_at)
        + timedelta(minutes=snapshot_extra_minutes(session))
        < cutoff
    ]


async def finalize_expired_sessions(db: AsyncSession) -> int:
    """Сессии с истёкшим дедлайном (+grace) завершаются сервером с автопроверкой ответов.

    Офлайн-попытки с политикой PAUSE не завершаются по дедлайну (время приостановлено):
    дедлайн продлевается при возврате студента, а без возврата попытка закрывается после
    конца окна экзамена.
    """
    cutoff = utc_now() - timedelta(seconds=get_settings().submission_grace_seconds)
    candidates = list(
        await db.scalars(
            select(ExamSession.id)
            .where(
                ExamSession.status.in_([str(item) for item in ACTIVE_SESSION_STATUSES]),
                ExamSession.server_deadline.is_not(None),
                ExamSession.server_deadline < cutoff,
                not_(_paused_offline()),
            )
            .order_by(ExamSession.server_deadline)
            .limit(FINALIZE_BATCH)
        )
    )
    candidates += await _paused_after_window(db, cutoff)
    await db.commit()
    finalized = 0
    for session_id in candidates:
        try:
            deadline = await _finalize_one(db, session_id, cutoff)
        except Exception:  # noqa: BLE001 - одна сессия не блокирует остальные
            logger.exception("auto-submit failed for session %s", session_id)
            await db.rollback()
            continue
        if deadline is False:
            continue
        finalized += 1
        await publish_to_both(
            session_id, "session.status", _status_payload(SessionStatus.COMPLETED, deadline)
        )
    return finalized


async def _terminate_offline(
    db: AsyncSession, session_id: str, now: datetime
) -> datetime | None | bool:
    session = await db.scalar(
        select(ExamSession)
        .where(ExamSession.id == session_id, ExamSession.status == SessionStatus.TEMP_OFFLINE)
        .with_for_update(skip_locked=True)
    )
    snapshot = (session.policy_snapshot or {}) if session is not None else {}
    if session is None or session.last_heartbeat_at is None:
        await db.rollback()
        return False
    limit = timedelta(minutes=int(snapshot.get("offline_terminate_minutes") or 15))
    if now - as_utc(session.last_heartbeat_at) < limit:
        await db.rollback()
        return False
    session.submitted_at = now
    graded = await grade_safely(db, session, grader=grade_session)
    session.status = SessionStatus.TERMINATED
    session.termination_reason = OFFLINE_POLICY
    deadline = session.server_deadline
    add_audit_log(
        db,
        request=None,
        action="session.terminated",
        object_type="exam_session",
        organization_id=session.organization_id,
        object_id=session_id,
        new_values={
            "reason": "offline_policy",
            "policy_id": snapshot.get("policy_id"),
            "auto_graded": graded,
            "score_earned": _number(session.score_earned),
            "score_possible": _number(session.score_possible),
        },
    )
    await db.commit()
    return deadline


async def apply_offline_policy(db: AsyncSession) -> int:
    """TEMP_OFFLINE дольше лимита политики при offline_action=TERMINATE → TERMINATED.

    Выбираются только сессии с политикой TERMINATE (без общего лимита строк: сессии с
    CONTINUE не блокируются и не вытесняют нужные).
    """
    now = utc_now()
    candidates = list(
        await db.scalars(
            select(ExamSession.id).where(
                ExamSession.status == SessionStatus.TEMP_OFFLINE,
                ExamSession.policy_snapshot["offline_action"].as_string() == "TERMINATE",
                ExamSession.last_heartbeat_at < now - timedelta(minutes=1),
            )
        )
    )
    await db.commit()
    terminated = 0
    for session_id in candidates:
        try:
            deadline = await _terminate_offline(db, session_id, now)
        except Exception:  # noqa: BLE001
            logger.exception("offline policy failed for session %s", session_id)
            await db.rollback()
            continue
        if deadline is False:
            continue
        terminated += 1
        await publish_to_both(session_id, "session.terminated", {"reason": OFFLINE_POLICY})
        await publish_to_both(
            session_id, "session.status", _status_payload(SessionStatus.TERMINATED, deadline)
        )
    return terminated


async def close_stale_sessions(db: AsyncSession) -> int:
    """Сессии, не начатые до конца окна экзамена (CREATED…READY), закрываются (WINDOW_CLOSED)."""
    now = utc_now()
    rows = (
        await db.execute(
            select(ExamSession, Exam.ends_at)
            .join(Exam, Exam.id == ExamSession.exam_id)
            .where(
                ExamSession.status.in_([str(item) for item in PRE_START_STATUSES]),
                Exam.ends_at < now,
            )
        )
    ).all()
    # Попытка по личному сроку повторного доступа ждёт до его окончания.
    candidates = [
        session.id for session, ends_at in rows if snapshot_window_end(session, ends_at) < now
    ]
    await db.commit()
    closed = 0
    for session_id in candidates:
        try:
            session = await db.scalar(
                select(ExamSession)
                .where(
                    ExamSession.id == session_id,
                    ExamSession.status.in_([str(item) for item in PRE_START_STATUSES]),
                )
                .with_for_update(skip_locked=True)
            )
            if session is None:
                await db.rollback()
                continue
            previous = session.status
            session.status = SessionStatus.TERMINATED
            session.termination_reason = WINDOW_CLOSED
            add_audit_log(
                db,
                request=None,
                action="session.window_closed",
                object_type="exam_session",
                organization_id=session.organization_id,
                object_id=session_id,
                old_values={"status": previous},
                new_values={"status": SessionStatus.TERMINATED, "reason": WINDOW_CLOSED},
            )
            await db.commit()
        except Exception:  # noqa: BLE001
            logger.exception("closing stale session %s failed", session_id)
            await db.rollback()
            continue
        closed += 1
        await publish_to_both(
            session_id, "session.status", _status_payload(SessionStatus.TERMINATED, None)
        )
    return closed


Task = Callable[[AsyncSession], Awaitable[int]]


def maintenance_tasks(storage: EvidenceStorage) -> list[tuple[str, Task]]:
    from app.studies.followup import scheduled

    enabled = get_settings().is_development and get_settings().studies_enabled
    return [
        *([("study_followups", scheduled)] if enabled else []),
        ("offline", mark_offline_sessions),
        ("finalized", finalize_expired_sessions),
        ("terminated", apply_offline_policy),
        ("window_closed", close_stale_sessions),
        ("evidence_purged", lambda db: purge_expired_evidence(db, storage)),
        ("evidence_pending_purged", lambda db: purge_stale_pending_evidence(db, storage)),
        ("identity_purged", lambda db: purge_expired_identity_checks(db, storage)),
        ("identity_pending_purged", lambda db: purge_stale_pending_identity(db, storage)),
        ("face_pending_purged", lambda db: purge_stale_pending_face_references(db, storage)),
        ("refresh_tokens_purged", purge_expired_refresh_tokens),
        # Итоги попыток LMS-экзаменов: outbox и подписанная отправка в LMS (app/lms_service.py).
        ("lms_results", lms_process_results),
    ]


async def run_once(storage: EvidenceStorage | None = None) -> dict[str, int]:
    """Один цикл; каждая задача — в своей сессии БД и своём try. Сбой задачи → -1."""
    storage = storage or get_evidence_storage()
    results: dict[str, int] = {}
    for name, task in maintenance_tasks(storage):
        try:
            async with get_session_factory()() as db:
                results[name] = await task(db)
        except Exception:  # noqa: BLE001 - worker должен пережить временные сбои
            logger.exception("maintenance task %s failed", name)
            results[name] = -1
    logger.info("maintenance cycle: %s", results)
    return results


def write_heartbeat(path: str | None = None) -> None:
    """Атомарно пишет Unix-время (секунды) в WORKER_HEARTBEAT_FILE."""
    target = Path(path or os.environ.get(HEARTBEAT_FILE_ENV) or DEFAULT_HEARTBEAT_FILE)
    temporary = target.with_name(f".{target.name}.tmp")
    try:
        temporary.write_text(str(int(time.time())))
        os.replace(temporary, target)
    except OSError:
        logger.warning("cannot write worker heartbeat file")


async def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="Proctoring maintenance worker")
    parser.add_argument("--loop", action="store_true", help="run forever")
    parser.add_argument("--interval", type=int, default=60, help="seconds between cycles")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    # Inference is an independent coroutine. A slow model must never delay expiry or grading.
    from app.post_test import enabled, run_queue
    from app.studies.runtime import worker as study_worker

    cfg = get_settings()
    jobs = []
    if args.loop and enabled():
        jobs.append(asyncio.create_task(run_queue()))
    if args.loop and cfg.is_development and cfg.studies_enabled and cfg.study_model_enabled:
        jobs.append(asyncio.create_task(study_worker()))
    try:
        while True:
            started = time.monotonic()
            try:
                results = await run_once()
                ok = all(value >= 0 for value in results.values())
                record_worker_cycle(results, time.monotonic() - started, ok)
                # Цикл жив, если хотя бы одна задача выполнилась (БД доступна).
                if any(value >= 0 for value in results.values()):
                    write_heartbeat()
            except Exception:  # noqa: BLE001 - worker должен пережить временные сбои БД
                record_worker_cycle(None, time.monotonic() - started, False)
                logger.exception("maintenance cycle failed")
            if not args.loop:
                break
            await asyncio.sleep(max(5, args.interval))
    finally:
        for job in jobs:
            job.cancel()
        await asyncio.gather(*jobs, return_exceptions=True)
        await close_redis()
        await engine.dispose()


if __name__ == "__main__":
    asyncio.run(main())

"""Сдача экзамена студентом: назначения, создание попытки, получение попытки, сдача.

Согласие, проверка системы и старт — ``app.session_lifecycle_api``; ответы и файлы ответов —
``app.session_answers_api``; оба роутера подключены к ``router`` этого модуля."""

import hashlib
import json

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request, status
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import raiseload, selectinload

from app.audit import add_audit_log
from app.authz import owned_session
from app.config import get_settings
from app.db import get_db
from app.delivery_view import (
    delivery_exam,
    last_session_summary,
    start_blocked_reason,
    student_exam,
    student_session,
)
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.exam_bank_sync import attempt_question_pool
from app.grading import grade_session
from app.lms_service import push_session_result
from app.models import (
    ACTIVE_SESSION_STATUSES,
    OPEN_SESSION_STATUSES,
    Exam,
    ExamAssignment,
    ExamSession,
    ExamStatus,
    ProctoringPolicy,
    Question,
    SessionStatus,
    StudentAnswer,
    uuid_str,
)
from app.organization_settings import read_controls
from app.processing_policy import ensure_pilot_running, freeze_attempt_policy
from app.schemas import (
    ActiveSessionSummary,
    AnswerResponse,
    AssignmentSummaryResponse,
    SessionCreateRequest,
    SessionDetailResponse,
    SessionResponse,
)
from app.schemas_delivery import ProctoringBlockResponse
from app.score_release import awaiting_review, is_awaiting_review
from app.session_answers_api import router as answers_router
from app.session_lifecycle_api import iso, publish_status
from app.session_lifecycle_api import router as lifecycle_router
from app.session_rules import (
    FINISHED_SESSION_STATUSES,
    attempt_limit,
    build_policy_snapshot,
    clamp_extra_minutes,
    deadline_passed,
    proctoring_block,
    resume_after_offline,
    select_question_ids,
    snapshot_extra_minutes,
    window_end,
)
from app.timeutils import utc_now

router = APIRouter(tags=["sessions"])
router.include_router(lifecycle_router)
router.include_router(answers_router)


@router.get("/me/assignments", response_model=list[AssignmentSummaryResponse])
async def my_assignments(
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
) -> list[AssignmentSummaryResponse]:
    now = utc_now()
    rows = (
        await db.execute(
            select(ExamAssignment, Exam)
            .join(Exam, Exam.id == ExamAssignment.exam_id)
            .options(raiseload(Exam.questions))
            .where(
                ExamAssignment.student_id == principal.user.id,
                ExamAssignment.organization_id == principal.organization_id,
                Exam.status == ExamStatus.PUBLISHED,
            )
            .order_by(Exam.starts_at, Exam.id)
        )
    ).all()
    assignment_ids = [assignment.id for assignment, _ in rows]
    sessions = (
        list(
            await db.scalars(
                select(ExamSession)
                .where(ExamSession.assignment_id.in_(assignment_ids))
                .order_by(ExamSession.attempt_number)
            )
        )
        if assignment_ids
        else []
    )
    by_assignment: dict[str, list[ExamSession]] = {}
    for session in sessions:
        by_assignment.setdefault(session.assignment_id, []).append(session)
    waiting = await awaiting_review(db, sessions)
    result: list[AssignmentSummaryResponse] = []
    for assignment, exam in rows:
        attempts = by_assignment.get(assignment.id, [])
        active = next((s for s in attempts if s.status in OPEN_SESSION_STATUSES), None)
        reason = start_blocked_reason(exam, attempts, active, now, assignment)
        result.append(
            AssignmentSummaryResponse(
                id=assignment.id,
                exam=student_exam(exam, assignment),
                attempts_used=len(attempts),
                active_session=(
                    ActiveSessionSummary(
                        id=active.id,
                        status=active.status,
                        attempt_number=active.attempt_number,
                        server_deadline=active.server_deadline,
                        started_at=active.started_at,
                    )
                    if active
                    else None
                ),
                last_session=last_session_summary(attempts, waiting),
                can_start=reason is None,
                start_blocked_reason=reason,
                extra_time_minutes=clamp_extra_minutes(assignment.extra_time_minutes),
                server_time=now,
            )
        )
    return result


@router.post("/sessions", response_model=SessionResponse, status_code=status.HTTP_201_CREATED)
async def create_session(
    payload: SessionCreateRequest,
    request: Request,
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
) -> SessionResponse:
    # Блокировка назначения сериализует параллельные создания попытки одним студентом.
    assignment = await db.scalar(
        select(ExamAssignment)
        .where(
            ExamAssignment.id == payload.assignment_id,
            ExamAssignment.organization_id == principal.organization_id,
            ExamAssignment.student_id == principal.user.id,
        )
        .with_for_update()
    )
    if assignment is None:
        raise api_error(status.HTTP_404_NOT_FOUND, "ASSIGNMENT_NOT_FOUND", "Assignment not found")
    exam = await db.get(Exam, assignment.exam_id, options=[raiseload(Exam.questions)])
    if exam is None or exam.status != ExamStatus.PUBLISHED:
        raise api_error(status.HTTP_409_CONFLICT, "EXAM_UNAVAILABLE", "Exam is unavailable")
    now = utc_now()
    if now < exam.starts_at:
        raise api_error(
            status.HTTP_409_CONFLICT,
            "EXAM_NOT_STARTED",
            "Exam has not started yet",
            starts_at=iso(exam.starts_at),
            server_time=iso(now),
        )
    if window_end(exam, assignment) <= now:
        raise api_error(status.HTTP_409_CONFLICT, "EXAM_WINDOW_CLOSED", "Exam window is closed")
    existing = list(
        await db.scalars(select(ExamSession).where(ExamSession.assignment_id == assignment.id))
    )
    open_session = next((s for s in existing if s.status in OPEN_SESSION_STATUSES), None)
    if open_session is not None:
        # Формат detail сохранён с фазы A: клиент открывает detail.session_id.
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={"code": "SESSION_ALREADY_OPEN", "session_id": open_session.id},
        )
    attempt_number = len(existing) + 1
    if attempt_number > attempt_limit(exam, assignment):
        raise api_error(status.HTTP_409_CONFLICT, "NO_ATTEMPTS_LEFT", "No attempts remaining")
    # Политика экзамена (если выбрана версия) или активная политика организации.
    policy_filter = (
        ProctoringPolicy.id == exam.policy_id
        if exam.policy_id
        else ProctoringPolicy.is_active.is_(True)
    )
    policy = await db.scalar(
        select(ProctoringPolicy).where(
            ProctoringPolicy.organization_id == principal.organization_id, policy_filter
        )
    )
    exam_question_ids = await attempt_question_pool(db, exam)
    session_id = uuid_str()
    selected = select_question_ids(session_id, exam_question_ids, exam.questions_per_attempt)
    if selected is None and exam.question_bank_id:
        # Экзамен по предмету: в нём могут остаться удалённые из банка вопросы — попытке
        # явно перечисляются только активные.
        selected = exam_question_ids
    snapshot = build_policy_snapshot(exam, policy, assignment)
    if get_settings().controls_active:
        controls = await read_controls(db, principal.organization_id)
        snapshot["monitoring"] = controls.monitoring.model_dump()
    # The profile is frozen here, before the equipment check: later changes of the organization
    # settings never touch this attempt. An unknown profile or a conflict stops the launch.
    profile = principal.processing_profile
    # A paused pilot starts no new attempt and never falls back to another profile.
    await ensure_pilot_running(db, principal.organization_id, profile)
    version = freeze_attempt_policy(profile, snapshot)
    session = ExamSession(
        id=session_id,
        organization_id=principal.organization_id,
        exam_id=exam.id,
        assignment_id=assignment.id,
        student_id=principal.user.id,
        attempt_number=attempt_number,
        status=SessionStatus.CREATED,
        policy_snapshot=snapshot,
        processing_profile=profile,
        policy_version=version,
        config_hash=hashlib.sha256(
            json.dumps(snapshot, sort_keys=True, separators=(",", ":")).encode("utf-8")
        ).hexdigest(),
        selected_question_ids=selected,
    )
    db.add(session)
    try:
        await db.flush()
    except IntegrityError as exc:
        await db.rollback()
        raise api_error(
            status.HTTP_409_CONFLICT, "ATTEMPT_CONFLICT", "Attempt already exists"
        ) from exc
    add_audit_log(
        db,
        request=request,
        action="session.created",
        object_type="exam_session",
        organization_id=principal.organization_id,
        actor_id=principal.user.id,
        object_id=session_id,
        new_values={
            "exam_id": exam.id,
            "attempt_number": attempt_number,
            "policy_id": snapshot.get("policy_id"),
            "question_count": len(selected) if selected is not None else len(exam_question_ids),
            "random_selection": selected is not None,
            "extra_time_minutes": snapshot.get("extra_time_minutes", 0),
        },
    )
    await db.commit()
    return student_session(session, awaiting_review=False)


@router.post("/sessions/{session_id}/submit", response_model=SessionResponse)
async def submit_session(
    session_id: str,
    request: Request,
    background_tasks: BackgroundTasks,
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
) -> SessionResponse:
    session = await owned_session(db, session_id, principal, lock=True)
    if session.status in FINISHED_SESSION_STATUSES:
        # Идемпотентно: повтор после потерянного ответа или сессия уже закрыта worker'ом.
        return student_session(session, awaiting_review=await is_awaiting_review(db, session))
    if session.status not in ACTIVE_SESSION_STATUSES | {SessionStatus.SUBMITTING}:
        raise api_error(
            status.HTTP_409_CONFLICT,
            "SESSION_NOT_SUBMITTABLE",
            "Session cannot be submitted",
            session_status=str(session.status),
        )
    now = utc_now()
    # Возврат после офлайна: при политике PAUSE дедлайн продлевается до расчёта опоздания.
    await resume_after_offline(db, session, now)
    # Просроченный submit принимается, пока worker не завершил сессию сам, но фиксируется
    # в аудите: время сдачи — серверное, задержка видна проверяющему.
    late_by = (
        max(0, int((now - session.server_deadline).total_seconds()))
        if session.server_deadline and deadline_passed(session, now)
        else 0
    )
    session.status = SessionStatus.SUBMITTING
    session.submitted_at = now
    await grade_session(db, session)
    session.status = SessionStatus.COMPLETED
    add_audit_log(
        db,
        request=request,
        action="session.submitted",
        object_type="exam_session",
        organization_id=principal.organization_id,
        actor_id=principal.user.id,
        object_id=session.id,
        new_values={
            "status": SessionStatus.COMPLETED,
            "late_by_seconds": late_by,
            "score_earned": None if session.score_earned is None else float(session.score_earned),
            "score_possible": None
            if session.score_possible is None
            else float(session.score_possible),
            "grading_status": session.grading_status,
        },
    )
    await db.commit()
    result = student_session(session, awaiting_review=await is_awaiting_review(db, session))
    await publish_status(session, "student", "review")
    # Экзамен из LMS (MOOC): итог уходит туда сразу после ответа студенту (app/lms_service.py)
    background_tasks.add_task(push_session_result, session.id)
    return result


@router.get("/sessions/{session_id}", response_model=SessionDetailResponse)
async def get_session(
    session_id: str,
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
) -> SessionDetailResponse:
    session = await owned_session(db, session_id, principal)
    exam = await db.scalar(
        select(Exam)
        .options(selectinload(Exam.questions).selectinload(Question.options))
        .where(Exam.id == session.exam_id)
    )
    if exam is None:
        raise api_error(
            status.HTTP_500_INTERNAL_SERVER_ERROR,
            "SESSION_EXAM_MISSING",
            "Session exam could not be loaded",
        )
    answers = list(
        await db.scalars(
            select(StudentAnswer)
            .where(StudentAnswer.session_id == session.id)
            .order_by(StudentAnswer.question_id)
        )
    )
    # До старта и после завершения содержимое вопросов студенту не отдаётся.
    exam_view = await delivery_exam(
        db,
        session,
        exam,
        user_id=principal.user.id,
        include_questions=session.status in ACTIVE_SESSION_STATUSES,
    )
    return SessionDetailResponse(
        **student_session(
            session, awaiting_review=await is_awaiting_review(db, session)
        ).model_dump(),
        exam=exam_view,
        answers=[
            AnswerResponse(
                question_id=answer.question_id,
                value=answer.value_json,
                version=answer.version,
                server_timestamp=answer.server_timestamp,
            )
            for answer in answers
        ],
        server_time=utc_now(),
        proctoring=ProctoringBlockResponse.model_validate(proctoring_block(session)),
        extra_time_minutes=snapshot_extra_minutes(session),
    )

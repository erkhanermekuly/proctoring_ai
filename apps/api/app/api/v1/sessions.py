"""Сессии экзамена (ТЗ §18: POST /sessions, PATCH /sessions/{id}/answers, POST /sessions/{id}/heartbeat)."""

from __future__ import annotations

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from ...core.db import get_db
from ...core.errors import Forbidden, ValidationFailed
from ...core.ratelimit import check_rate_limit
from ...core.rbac import Perm
from ...core.time import utcnow
from ...schemas.common import OkResponse
from ...schemas.sessions import (
    AnswerBatchIn,
    AnswerBatchOut,
    AnswerState,
    ConsentIn,
    GradeIn,
    HeartbeatIn,
    OverrideIn,
    ResultsOut,
    SessionBrief,
    SessionCreate,
    SessionOut,
    SubmitIn,
    SyncOut,
    SystemCheckIn,
    VerdictOut,
    VerdictOverrideIn,
)
from ...services import session_runtime
from ...services import sessions as svc
from ...services import verdict as verdict_service
from ..deps import CurrentUser, get_current_user, require

router = APIRouter(prefix="/sessions", tags=["sessions"])


@router.post("", response_model=SessionOut, status_code=201)
async def create_session(body: SessionCreate, user: CurrentUser = Depends(require(Perm.SESSIONS_TAKE)), db: AsyncSession = Depends(get_db, scope="function")) -> SessionOut:
    await check_rate_limit("session", user.id)
    session = await svc.create_or_resume(db, user, body.exam_id, body.client_info)
    return SessionOut(**await svc.build_session_out(db, session))


@router.get("/mine", response_model=list[SessionBrief])
async def my_sessions(user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")) -> list[SessionBrief]:
    # свои попытки: AI-вердикт и причина решения студенту не показываются — только annulled (ADR-022)
    hidden = {"verdict": None, "verdict_override": None, "override_reason": None, "override_by": None, "override_at": None, "ai_summary": None}
    return [SessionBrief.model_validate(s).model_copy(update=hidden) for s in await svc.list_mine(db, user)]


@router.get("/{session_id}", response_model=SessionOut)
async def get_session(session_id: str, user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")) -> SessionOut:
    session = await svc.get_session_for_user(db, session_id, user)
    return SessionOut(**await svc.build_session_out(db, session, include_questions=session.user_id == user.id or user.has(Perm.RESULTS_READ), staff_view=session.user_id != user.id))


@router.post("/{session_id}/system-check", response_model=SessionOut)
async def system_check(session_id: str, body: SystemCheckIn, user: CurrentUser = Depends(require(Perm.SESSIONS_TAKE)), db: AsyncSession = Depends(get_db, scope="function")) -> SessionOut:
    await check_rate_limit("session", user.id)
    session = await svc.get_session_for_user(db, session_id, user, staff_ok=False)
    session = await svc.system_check(db, user, session, body)
    return SessionOut(**await svc.build_session_out(db, session))


@router.post("/{session_id}/consent", response_model=SessionOut)
async def consent(session_id: str, body: ConsentIn, user: CurrentUser = Depends(require(Perm.SESSIONS_TAKE)), db: AsyncSession = Depends(get_db, scope="function")) -> SessionOut:
    await check_rate_limit("session", user.id)
    session = await svc.get_session_for_user(db, session_id, user, staff_ok=False)
    session = await svc.consent(db, user, session, body)
    return SessionOut(**await svc.build_session_out(db, session))


@router.post("/{session_id}/start", response_model=SessionOut)
async def start(session_id: str, user: CurrentUser = Depends(require(Perm.SESSIONS_TAKE)), db: AsyncSession = Depends(get_db, scope="function")) -> SessionOut:
    await check_rate_limit("session", user.id)
    session = await svc.get_session_for_user(db, session_id, user, staff_ok=False)
    session = await svc.start(db, user, session)
    return SessionOut(**await svc.build_session_out(db, session))


@router.patch("/{session_id}/answers", response_model=AnswerBatchOut)
async def save_answers(session_id: str, body: AnswerBatchIn, user: CurrentUser = Depends(require(Perm.SESSIONS_TAKE)), db: AsyncSession = Depends(get_db, scope="function")) -> AnswerBatchOut:
    await check_rate_limit("session", user.id)
    session = await svc.get_session_for_user(db, session_id, user, staff_ok=False)
    results = await svc.save_answers(db, user, session, body)
    return AnswerBatchOut(results=results, server_time=utcnow(), deadline_at=session.deadline_at, status=session.status.value)


@router.get("/{session_id}/answers", response_model=list[AnswerState])
async def list_answers(session_id: str, user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")) -> list[AnswerState]:
    session = await svc.get_session_for_user(db, session_id, user)
    if session.user_id != user.id and not user.has_any(Perm.RESULTS_READ, Perm.RESULTS_GRADE):
        raise Forbidden("Нет доступа к ответам")
    return [AnswerState(question_id=a.question_id, answer=a.answer, version=a.version, updated_at=a.updated_at, is_final=a.is_final) for a in await svc.list_answers(db, session)]


@router.get("/{session_id}/sync", response_model=SyncOut)
async def sync(session_id: str, user: CurrentUser = Depends(require(Perm.SESSIONS_TAKE)), db: AsyncSession = Depends(get_db, scope="function")) -> SyncOut:
    session = await svc.get_session_for_user(db, session_id, user, staff_ok=False)
    return SyncOut(**await svc.sync_state(db, session))


@router.post("/{session_id}/heartbeat", response_model=dict)
async def heartbeat(session_id: str, body: HeartbeatIn | None = None, user: CurrentUser = Depends(require(Perm.SESSIONS_TAKE)), db: AsyncSession = Depends(get_db, scope="function")) -> dict:
    await check_rate_limit("session", user.id)
    session = await svc.get_session_for_user(db, session_id, user, staff_ok=False)
    body = body or HeartbeatIn()
    if body.sensor_status:
        await session_runtime.update_sensor_status(db, session, body.sensor_status)
    return await session_runtime.process_heartbeat(db, session, seq=body.seq, last_event_seq=body.last_event_seq, client_time=body.client_time.isoformat() if body.client_time else None)


@router.post("/{session_id}/submit", response_model=SessionOut)
async def submit(session_id: str, body: SubmitIn, user: CurrentUser = Depends(require(Perm.SESSIONS_TAKE)), db: AsyncSession = Depends(get_db, scope="function")) -> SessionOut:
    await check_rate_limit("session", user.id)
    if not body.confirm:
        raise ValidationFailed("Требуется подтверждение завершения экзамена")
    session = await svc.get_session_for_user(db, session_id, user, staff_ok=False)
    session = await svc.submit_session(db, session, actor_id=user.id, reason="student_submit")
    return SessionOut(**await svc.build_session_out(db, session, include_questions=False))


@router.get("/{session_id}/results", response_model=ResultsOut)
async def results(session_id: str, user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")) -> ResultsOut:
    session = await svc.get_session_for_user(db, session_id, user)
    return ResultsOut(**await svc.results(db, user, session))


@router.post("/{session_id}/answers/{question_id}/grade", response_model=AnswerState)
async def grade(session_id: str, question_id: str, body: GradeIn, user: CurrentUser = Depends(require(Perm.RESULTS_GRADE)), db: AsyncSession = Depends(get_db, scope="function")) -> AnswerState:
    session = await svc.get_session_for_user(db, session_id, user)
    a = await svc.grade_answer(db, user, session, question_id, body.score, body.comment)
    return AnswerState(question_id=a.question_id, answer=a.answer, version=a.version, updated_at=a.updated_at, is_final=a.is_final)


@router.post("/{session_id}/answers/{question_id}/override", response_model=AnswerState)
async def override(session_id: str, question_id: str, body: OverrideIn, user: CurrentUser = Depends(require(Perm.RESULTS_OVERRIDE)), db: AsyncSession = Depends(get_db, scope="function")) -> AnswerState:
    session = await svc.get_session_for_user(db, session_id, user)
    a = await svc.override_answer(db, user, session, question_id, answer=body.answer, score=body.score, reason=body.reason)
    return AnswerState(question_id=a.question_id, answer=a.answer, version=a.version, updated_at=a.updated_at, is_final=a.is_final)


@router.post("/{session_id}/terminate", response_model=OkResponse)
async def terminate(session_id: str, reason: str = "manual", user: CurrentUser = Depends(require(Perm.SESSIONS_MANAGE, Perm.PROCTOR_TERMINATE, any_of=True)), db: AsyncSession = Depends(get_db, scope="function")) -> OkResponse:
    session = await svc.get_session_for_user(db, session_id, user)
    await svc.terminate_session(db, session, actor_id=user.id, reason=reason)
    return OkResponse(message="Сессия завершена")


@router.patch("/{session_id}/verdict-override", response_model=VerdictOut)
async def verdict_override(session_id: str, body: VerdictOverrideIn, user: CurrentUser = Depends(require(Perm.RESULTS_GRADE, Perm.INCIDENTS_FINAL, any_of=True)), db: AsyncSession = Depends(get_db, scope="function")) -> VerdictOut:
    """«Засчитать»/«Аннулировать» результат с обязательной причиной (ADR-022): преподаватель экзамена (results:grade), комиссия (incidents:final), администратор."""
    session = await svc.get_session_for_user(db, session_id, user)
    session = await verdict_service.override(db, user, session, action=body.action, reason=body.reason)
    return VerdictOut(session_id=session.id, **verdict_service.verdict_fields(session))

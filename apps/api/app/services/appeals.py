"""Апелляции (ТЗ §4, §7, §35): подача студентом, решение комиссии, связь с инцидентом."""

from __future__ import annotations

from datetime import timedelta
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..api.deps import CurrentUser
from ..core.audit import write_audit
from ..core.errors import Conflict, Forbidden, NotFound
from ..core.rbac import Perm
from ..core.states import AppealStatus, IncidentStatus, SessionStatus, assert_transition
from ..core.time import utcnow
from ..models.admin import Notification
from ..models.auth import User
from ..models.exam import Exam, ExamSession
from ..models.proctoring import Appeal, Incident, IncidentReview
from ..schemas.appeals import AppealCreate, AppealDecisionIn


async def create(db: AsyncSession, user: CurrentUser, data: AppealCreate) -> Appeal:
    session = (await db.execute(select(ExamSession).where(ExamSession.id == data.session_id))).scalar_one_or_none()
    if session is None or session.organization_id != user.organization_id:
        raise NotFound("Сессия не найдена")
    if session.user_id != user.id:
        raise Forbidden("Апелляцию может подать только участник экзамена")
    exam = (await db.execute(select(Exam).where(Exam.id == session.exam_id))).scalar_one()
    if not exam.appeals_enabled:
        raise Conflict("Апелляции по этому экзамену отключены", code="appeals_disabled")
    if session.status not in (SessionStatus.COMPLETED, SessionStatus.TERMINATED):
        raise Conflict("Апелляция возможна только после завершения экзамена", code="session_not_finished")
    ended = session.completed_at or session.terminated_at or utcnow()
    if exam.appeal_window_hours and utcnow() > ended + timedelta(hours=exam.appeal_window_hours):
        raise Conflict("Срок подачи апелляции истёк", code="appeal_window_closed")
    incident = None
    if data.incident_id:
        incident = (await db.execute(select(Incident).where(Incident.id == data.incident_id, Incident.session_id == session.id))).scalar_one_or_none()
        if incident is None:
            raise NotFound("Инцидент не найден")
        dup = (await db.execute(select(func.count()).select_from(Appeal).where(Appeal.incident_id == incident.id, Appeal.status.in_([AppealStatus.SUBMITTED, AppealStatus.UNDER_REVIEW])))).scalar_one()
        if dup:
            raise Conflict("По этому инциденту уже есть открытая апелляция", code="appeal_exists")
    appeal = Appeal(organization_id=session.organization_id, session_id=session.id, incident_id=incident.id if incident else None, student_id=user.id, reason=data.reason, status=AppealStatus.SUBMITTED, attachments=data.attachments or None)
    db.add(appeal)
    await db.flush()
    if incident is not None and incident.status in (IncidentStatus.CONFIRMED, IncidentStatus.REJECTED, IncidentStatus.INCONCLUSIVE):
        assert_transition("incident", incident.status.value, IncidentStatus.APPEALED.value)
        prev = incident.status.value
        incident.status = IncidentStatus.APPEALED
        db.add(IncidentReview(incident_id=incident.id, reviewer_id=user.id, reviewer_role="student", decision="APPEALED", previous_status=prev, new_status="APPEALED", comment=f"Апелляция {appeal.id}"))
        db.add(incident)
    await write_audit(db, action="appeal.create", object_type="appeal", object_id=appeal.id, actor_id=user.id, actor_role=user.primary_role, organization_id=session.organization_id, new_values={"session_id": session.id, "incident_id": appeal.incident_id}, ip=user.ip)
    return appeal


async def get(db: AsyncSession, user: CurrentUser, appeal_id: str) -> Appeal:
    a = (await db.execute(select(Appeal).where(Appeal.id == appeal_id, Appeal.organization_id == user.organization_id))).scalar_one_or_none()
    if a is None:
        raise NotFound("Апелляция не найдена")
    if a.student_id != user.id and not user.has_any(Perm.APPEALS_READ, Perm.APPEALS_DECIDE):
        raise Forbidden("Нет доступа к апелляции")
    return a


async def list_appeals(db: AsyncSession, user: CurrentUser, *, status: str | None = None, exam_id: str | None = None, page: int = 1, page_size: int = 50) -> tuple[list[Appeal], int]:
    stmt = select(Appeal).where(Appeal.organization_id == user.organization_id)
    if not user.has_any(Perm.APPEALS_READ, Perm.APPEALS_DECIDE):
        stmt = stmt.where(Appeal.student_id == user.id)
    if status:
        stmt = stmt.where(Appeal.status == status)
    if exam_id:
        stmt = stmt.where(Appeal.session_id.in_(select(ExamSession.id).where(ExamSession.exam_id == exam_id)))
    total = (await db.execute(select(func.count()).select_from(stmt.subquery()))).scalar_one()
    rows = (await db.execute(stmt.order_by(Appeal.created_at.desc()).offset((page - 1) * page_size).limit(page_size))).scalars().all()
    return list(rows), total


async def detail(db: AsyncSession, user: CurrentUser, appeal_id: str) -> dict[str, Any]:
    a = await get(db, user, appeal_id)
    session = (await db.execute(select(ExamSession).where(ExamSession.id == a.session_id))).scalar_one()
    exam = (await db.execute(select(Exam).where(Exam.id == session.exam_id))).scalar_one()
    student = (await db.execute(select(User).where(User.id == a.student_id))).scalar_one()
    incident = (await db.execute(select(Incident).where(Incident.id == a.incident_id))).scalar_one_or_none() if a.incident_id else None
    return {
        **{k: getattr(a, k) for k in ("id", "organization_id", "session_id", "incident_id", "student_id", "reason", "status", "decision_comment", "decided_by", "decided_at", "attachments", "created_at", "updated_at")},
        "exam_id": exam.id, "exam_title": exam.title, "student": {"id": student.id, "full_name": student.full_name, "student_id": student.student_id},
        "incident": {"id": incident.id, "type": incident.incident_type, "severity": incident.severity, "status": incident.status.value, "summary": incident.summary} if incident else None,
    }


async def decide(db: AsyncSession, user: CurrentUser, appeal: Appeal, data: AppealDecisionIn) -> Appeal:
    target = AppealStatus(data.status)
    assert_transition("appeal", appeal.status.value, target.value)
    prev = appeal.status.value
    appeal.status = target
    if target in (AppealStatus.ACCEPTED, AppealStatus.REJECTED):
        appeal.decision_comment = data.decision_comment
        appeal.decided_by = user.id
        appeal.decided_at = utcnow()
        if appeal.incident_id:
            incident = (await db.execute(select(Incident).where(Incident.id == appeal.incident_id))).scalar_one_or_none()
            if incident is not None and incident.status == IncidentStatus.APPEALED:
                incident.status = IncidentStatus.RESOLVED
                # принятая апелляция отменяет инцидент: last_decision=REJECTED исключает его из risk и вердикта
                # (risk.rejected_incident_ids); прежде статус переписывался REJECTED→RESOLVED и исключение терялось
                incident.last_decision = IncidentStatus.REJECTED.value if target == AppealStatus.ACCEPTED else incident.last_decision
                incident.last_reviewed_at = utcnow()
                db.add(IncidentReview(incident_id=incident.id, reviewer_id=user.id, reviewer_role=user.primary_role, decision="RESOLVED", previous_status="APPEALED", new_status="RESOLVED", comment=f"Апелляция {target.value}: {data.decision_comment or ''}"))
                db.add(incident)
                if target == AppealStatus.ACCEPTED:
                    from . import risk as risk_service
                    from . import verdict as verdict_service

                    await db.flush()
                    session = (await db.execute(select(ExamSession).where(ExamSession.id == appeal.session_id))).scalar_one()
                    await risk_service.recompute_session_risk(db, session.id)
                    await verdict_service.recompute(db, session)
        db.add(Notification(organization_id=appeal.organization_id, user_id=appeal.student_id, channel="internal", template="appeal_decision", subject="Решение по апелляции", body=f"Ваша апелляция рассмотрена: {'принята' if target == AppealStatus.ACCEPTED else 'отклонена'}. {data.decision_comment or ''}".strip(), payload={"appeal_id": appeal.id, "status": target.value}))
    db.add(appeal)
    await db.flush()
    await write_audit(db, action="appeal.decide", object_type="appeal", object_id=appeal.id, actor_id=user.id, actor_role=user.primary_role, organization_id=appeal.organization_id, old_values={"status": prev}, new_values={"status": target.value, "comment": data.decision_comment}, ip=user.ip)
    return appeal

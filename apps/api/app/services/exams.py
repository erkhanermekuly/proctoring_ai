"""Экзамены, секции, назначения, статистика, результаты (ТЗ §8, §18)."""

from __future__ import annotations

import statistics
from datetime import datetime
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from ..api.deps import CurrentUser
from ..core.audit import write_audit
from ..core.errors import Forbidden, NotFound, ValidationFailed
from ..core.rbac import Perm
from ..core.states import ExamStatus, SessionStatus, assert_transition
from ..core.time import utcnow
from ..models.admin import AIProfile, ProctoringPolicy
from ..models.auth import GroupMember, User
from ..models.exam import Exam, ExamAssignment, ExamSection, ExamSectionQuestion, ExamSession, Question, QuestionBank, StudentAnswer
from ..models.proctoring import Incident, ProctoringEvent
from ..schemas.exams import AssignmentCreate, ExamCreate, ExamQuestionCreate, ExamUpdate, SectionCreate, SectionUpdate
from ..schemas.questions import QuestionCreate
from . import questions as question_service

EXAM_LOAD = (selectinload(Exam.sections).selectinload(ExamSection.questions).selectinload(ExamSectionQuestion.question).selectinload(Question.options),)


def can_edit(user: CurrentUser, exam: Exam) -> bool:
    return exam.owner_id == user.id or user.is_admin()


def exam_max_score(exam: Exam) -> float:
    total = 0.0
    for s in exam.sections:
        pts = [float(sq.points if sq.points is not None else (s.points_override if s.points_override is not None else (sq.question.default_points if sq.question else 1.0))) for sq in s.questions]
        if s.random_count and 0 < s.random_count < len(pts):
            avg = sum(pts) / len(pts) if pts else 0.0
            total += avg * s.random_count
        else:
            total += sum(pts)
    return round(total, 4)


def exam_question_count(exam: Exam) -> int:
    n = 0
    for s in exam.sections:
        n += min(s.random_count, len(s.questions)) if s.random_count else len(s.questions)
    return n


async def reload_exam(db: AsyncSession, user: CurrentUser, exam_id: str) -> Exam:
    """Перечитывает экзамен с коллекциями после структурных изменений (populate_existing)."""
    exam = (await db.execute(select(Exam).options(*EXAM_LOAD).execution_options(populate_existing=True).where(Exam.id == exam_id, Exam.organization_id == user.organization_id))).scalar_one_or_none()
    if exam is None:
        raise NotFound("Экзамен не найден")
    return exam


async def get_exam(db: AsyncSession, user: CurrentUser, exam_id: str) -> Exam:
    exam = (await db.execute(select(Exam).options(*EXAM_LOAD).where(Exam.id == exam_id, Exam.organization_id == user.organization_id))).scalar_one_or_none()
    if exam is None:
        raise NotFound("Экзамен не найден")
    return exam


async def list_exams(db: AsyncSession, user: CurrentUser, *, status: str | None = None, course_id: str | None = None, mine: bool = False, search: str | None = None, page: int = 1, page_size: int = 50) -> tuple[list[Exam], int]:
    stmt = select(Exam).where(Exam.organization_id == user.organization_id)
    if mine or (not user.is_admin() and not user.has_any(Perm.PROCTOR_LIVE, Perm.INCIDENTS_FINAL, Perm.RESULTS_READ)):
        stmt = stmt.where(Exam.owner_id == user.id)
    if status:
        stmt = stmt.where(Exam.status == status)
    if course_id:
        stmt = stmt.where(Exam.course_id == course_id)
    if search:
        stmt = stmt.where(Exam.title.ilike(f"%{search}%"))
    total = (await db.execute(select(func.count()).select_from(stmt.subquery()))).scalar_one()
    rows = (await db.execute(stmt.options(*EXAM_LOAD).order_by(Exam.created_at.desc()).offset((page - 1) * page_size).limit(page_size))).scalars().all()
    return list(rows), total


async def _validate_refs(db: AsyncSession, user: CurrentUser, policy_id: str | None, ai_profile_id: str | None) -> None:
    if policy_id:
        p = (await db.execute(select(ProctoringPolicy).where(ProctoringPolicy.id == policy_id))).scalar_one_or_none()
        if p is None or (p.organization_id not in (None, user.organization_id)):
            raise ValidationFailed("Политика прокторинга не найдена")
    if ai_profile_id:
        p = (await db.execute(select(AIProfile).where(AIProfile.id == ai_profile_id))).scalar_one_or_none()
        if p is None or (p.organization_id not in (None, user.organization_id)):
            raise ValidationFailed("AI-профиль не найден")


async def create_exam(db: AsyncSession, user: CurrentUser, data: ExamCreate) -> Exam:
    await _validate_refs(db, user, data.policy_id, data.ai_profile_id)
    payload = data.model_dump()
    if payload.get("policy_id") is None:
        default = (await db.execute(select(ProctoringPolicy).where(ProctoringPolicy.mode == data.proctoring_mode.value, ProctoringPolicy.is_template.is_(True), ProctoringPolicy.is_active.is_(True)).order_by(ProctoringPolicy.created_at.desc()))).scalars().first()
        payload["policy_id"] = default.id if default else None
    if payload.get("ai_profile_id") is None:
        prof = (await db.execute(select(AIProfile).where(AIProfile.is_default.is_(True), AIProfile.is_active.is_(True)).order_by(AIProfile.created_at.desc()))).scalars().first()
        payload["ai_profile_id"] = prof.id if prof else None
    exam = Exam(organization_id=user.organization_id, owner_id=user.id, **payload)
    db.add(exam)
    await db.flush()
    await write_audit(db, action="exam.create", object_type="exam", object_id=exam.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, new_values={"title": exam.title, "mode": exam.proctoring_mode.value}, ip=user.ip)
    return await get_exam(db, user, exam.id)


async def update_exam(db: AsyncSession, user: CurrentUser, exam_id: str, data: ExamUpdate) -> Exam:
    exam = await get_exam(db, user, exam_id)
    if not can_edit(user, exam):
        raise Forbidden("Редактировать экзамен может только владелец или администратор")
    if exam.status == ExamStatus.ARCHIVED:
        raise ValidationFailed("Архивный экзамен нельзя изменять")
    changes = data.model_dump(exclude_unset=True)
    await _validate_refs(db, user, changes.get("policy_id"), changes.get("ai_profile_id"))
    old = {k: getattr(exam, k) for k in changes}
    for k, v in changes.items():
        setattr(exam, k, v)
    exam.version += 1
    db.add(exam)
    await write_audit(db, action="exam.update", object_type="exam", object_id=exam.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values=old, new_values=changes, ip=user.ip)
    return await get_exam(db, user, exam.id)


async def set_status(db: AsyncSession, user: CurrentUser, exam_id: str, target: ExamStatus) -> Exam:
    exam = await get_exam(db, user, exam_id)
    if not can_edit(user, exam):
        raise Forbidden("Изменять статус экзамена может только владелец или администратор")
    assert_transition("exam", exam.status.value, target.value)
    if target == ExamStatus.PUBLISHED and exam_question_count(exam) == 0:
        raise ValidationFailed("Нельзя опубликовать экзамен без вопросов")
    old = exam.status.value
    exam.status = target
    if target == ExamStatus.PUBLISHED:
        exam.published_at = utcnow()
    db.add(exam)
    await write_audit(db, action=f"exam.{target.value.lower()}", object_type="exam", object_id=exam.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values={"status": old}, new_values={"status": target.value}, ip=user.ip)
    return exam


async def delete_exam(db: AsyncSession, user: CurrentUser, exam_id: str) -> None:
    """Полное удаление экзамена (ТЗ §8).

    Удалить можно только экзамен, по которому никто не сдавал: вместе с ним каскадом уходят
    назначения и секции, а собственный банк вопросов удаляется явно — он держится на exam_id
    с ON DELETE SET NULL и иначе остался бы сиротой.

    Если по экзамену есть сессии, удаление уничтожило бы результаты, инциденты и доказательства,
    поэтому такой экзамен только отправляют в архив (ADR-010: история неизменна).
    """
    exam = await get_exam(db, user, exam_id)
    if not can_edit(user, exam):
        raise Forbidden("Удалить экзамен может только владелец или администратор")
    sessions = (await db.execute(select(func.count()).select_from(ExamSession).where(ExamSession.exam_id == exam.id))).scalar_one()
    if sessions:
        raise ValidationFailed(
            "По экзамену есть сессии: удаление уничтожило бы результаты и доказательства. Отправьте экзамен в архив",
            details={"sessions": int(sessions)},
        )
    bank = (await db.execute(select(QuestionBank).where(QuestionBank.exam_id == exam.id))).scalars().first()
    await write_audit(
        db, action="exam.delete", object_type="exam", object_id=exam.id, actor_id=user.id, actor_role=user.primary_role,
        organization_id=user.organization_id, old_values={"title": exam.title, "status": exam.status.value}, ip=user.ip, user_agent=user.user_agent,
    )
    if bank is not None:
        await db.delete(bank)
    await db.delete(exam)
    await db.flush()


# ---------------------------------------------------------------- sections
async def _check_questions(db: AsyncSession, user: CurrentUser, question_ids: list[str]) -> None:
    if not question_ids:
        return
    found = set((await db.execute(select(Question.id).where(Question.id.in_(question_ids), Question.organization_id == user.organization_id))).scalars().all())
    missing = set(question_ids) - found
    if missing:
        raise ValidationFailed("Вопросы не найдены", details={"missing": sorted(missing)})


async def add_section(db: AsyncSession, user: CurrentUser, exam_id: str, data: SectionCreate) -> Exam:
    exam = await get_exam(db, user, exam_id)
    if not can_edit(user, exam):
        raise Forbidden("Недостаточно прав")
    await _check_questions(db, user, [q.question_id for q in data.questions])
    order_index = (await db.execute(select(func.count()).select_from(ExamSection).where(ExamSection.exam_id == exam.id))).scalar_one()
    section = ExamSection(exam_id=exam.id, title=data.title, order_index=order_index, bank_id=data.bank_id, random_count=data.random_count, shuffle_questions=data.shuffle_questions, points_override=data.points_override)
    db.add(section)
    await db.flush()
    for idx, q in enumerate(data.questions):
        db.add(ExamSectionQuestion(section_id=section.id, question_id=q.question_id, order_index=idx, points=q.points))
    exam.version += 1
    db.add(exam)
    await db.flush()
    await write_audit(db, action="exam.section.add", object_type="exam", object_id=exam.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, new_values={"section": data.title, "questions": len(data.questions)}, ip=user.ip)
    return await reload_exam(db, user, exam.id)


async def update_section(db: AsyncSession, user: CurrentUser, exam_id: str, section_id: str, data: SectionUpdate) -> Exam:
    exam = await get_exam(db, user, exam_id)
    if not can_edit(user, exam):
        raise Forbidden("Недостаточно прав")
    section = next((s for s in exam.sections if s.id == section_id), None)
    if section is None:
        raise NotFound("Секция не найдена")
    changes = data.model_dump(exclude_unset=True)
    questions = changes.pop("questions", None)
    for k, v in changes.items():
        setattr(section, k, v)
    if questions is not None:
        await _check_questions(db, user, [q["question_id"] for q in questions])
        for sq in list(section.questions):
            await db.delete(sq)
        await db.flush()
        for idx, q in enumerate(questions):
            db.add(ExamSectionQuestion(section_id=section.id, question_id=q["question_id"], order_index=idx, points=q.get("points")))
    exam.version += 1
    db.add(section)
    await db.flush()
    await write_audit(db, action="exam.section.update", object_type="exam", object_id=exam.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, new_values={"section_id": section.id, **changes, "questions": None if questions is None else len(questions)}, ip=user.ip)
    return await reload_exam(db, user, exam.id)


async def delete_section(db: AsyncSession, user: CurrentUser, exam_id: str, section_id: str) -> Exam:
    exam = await get_exam(db, user, exam_id)
    if not can_edit(user, exam):
        raise Forbidden("Недостаточно прав")
    section = next((s for s in exam.sections if s.id == section_id), None)
    if section is None:
        raise NotFound("Секция не найдена")
    await db.delete(section)
    exam.version += 1
    await db.flush()
    await write_audit(db, action="exam.section.delete", object_type="exam", object_id=exam.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values={"section_id": section_id}, ip=user.ip)
    return await reload_exam(db, user, exam.id)


# ------------------------------------------------- вопросы прямо в экзамене
EXAM_BANK_TITLE = "Вопросы экзамена «{title}»"
DEFAULT_SECTION_TITLE = "Вопросы"


async def exam_bank(db: AsyncSession, user: CurrentUser, exam: Exam) -> QuestionBank:
    """Собственный банк экзамена (создаётся при первом вопросе). Вопросы в нём доступны и из «Банка вопросов» (ТЗ §8)."""
    bank = (await db.execute(select(QuestionBank).where(QuestionBank.exam_id == exam.id, QuestionBank.organization_id == exam.organization_id).order_by(QuestionBank.created_at))).scalars().first()
    if bank is None:
        bank = QuestionBank(organization_id=exam.organization_id, course_id=exam.course_id, owner_id=exam.owner_id, title=EXAM_BANK_TITLE.format(title=exam.title)[:255], exam_id=exam.id)
        db.add(bank)
        await db.flush()
        await write_audit(db, action="question_bank.create", object_type="question_bank", object_id=bank.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, new_values={"title": bank.title, "exam_id": exam.id}, ip=user.ip)
    return bank


async def add_exam_question(db: AsyncSession, user: CurrentUser, exam_id: str, data: ExamQuestionCreate) -> Exam:
    """«Добавить вопрос» на вкладке экзамена: без ручной работы с банками и секциями. Вопрос сохраняется в банк
    экзамена (или банк выбранной секции) и сразу добавляется в секцию; секция «Вопросы» создаётся автоматически."""
    exam = await get_exam(db, user, exam_id)
    if not can_edit(user, exam):
        raise Forbidden("Недостаточно прав")
    if exam.status == ExamStatus.ARCHIVED:
        raise ValidationFailed("Архивный экзамен изменять нельзя")
    if data.section_id:
        section = next((s for s in exam.sections if s.id == data.section_id), None)
        if section is None:
            raise NotFound("Секция не найдена")
        bank = await exam_bank(db, user, exam) if section.bank_id is None else await question_service.get_bank(db, user, section.bank_id)
        if section.bank_id is None:
            section.bank_id = bank.id
    else:
        bank = await exam_bank(db, user, exam)
        section = next((s for s in exam.sections if s.bank_id == bank.id), None)
        if section is None:
            section = ExamSection(exam_id=exam.id, title=DEFAULT_SECTION_TITLE, order_index=len(exam.sections), bank_id=bank.id)
            db.add(section)
            await db.flush()
    question = await question_service.create_question(db, user, bank.id, QuestionCreate(**data.model_dump(exclude={"section_id"})))
    count = (await db.execute(select(func.count()).select_from(ExamSectionQuestion).where(ExamSectionQuestion.section_id == section.id))).scalar_one()
    db.add(ExamSectionQuestion(section_id=section.id, question_id=question.id, order_index=count, points=None))
    exam.version += 1
    db.add_all([exam, section])
    await db.flush()
    await write_audit(db, action="exam.question.add", object_type="exam", object_id=exam.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, new_values={"section_id": section.id, "question_id": question.id, "type": data.question_type.value}, ip=user.ip)
    return await reload_exam(db, user, exam.id)


async def remove_exam_question(db: AsyncSession, user: CurrentUser, exam_id: str, section_id: str, question_id: str) -> Exam:
    """Убрать вопрос из экзамена. Вопрос из собственного банка экзамена, больше нигде не используемый, деактивируется."""
    exam = await get_exam(db, user, exam_id)
    if not can_edit(user, exam):
        raise Forbidden("Недостаточно прав")
    if exam.status == ExamStatus.ARCHIVED:
        raise ValidationFailed("Архивный экзамен изменять нельзя")
    section = next((s for s in exam.sections if s.id == section_id), None)
    link = next((sq for sq in (section.questions if section else []) if sq.question_id == question_id), None)
    if section is None or link is None:
        raise NotFound("Вопрос в экзамене не найден")
    await db.delete(link)
    await db.flush()
    for idx, sq in enumerate(sorted((x for x in section.questions if x.id != link.id), key=lambda x: x.order_index)):
        sq.order_index = idx
        db.add(sq)
    question = link.question
    if question is not None:
        bank = await db.get(QuestionBank, question.bank_id)
        used_elsewhere = (await db.execute(select(func.count()).select_from(ExamSectionQuestion).where(ExamSectionQuestion.question_id == question_id))).scalar_one()
        if bank is not None and bank.exam_id == exam.id and not used_elsewhere:
            question.is_active = False
            db.add(question)
    exam.version += 1
    db.add(exam)
    await db.flush()
    await write_audit(db, action="exam.question.remove", object_type="exam", object_id=exam.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values={"section_id": section_id, "question_id": question_id}, ip=user.ip)
    return await reload_exam(db, user, exam.id)


# ------------------------------------------------------------- assignments
async def create_assignments(db: AsyncSession, user: CurrentUser, exam_id: str, data: AssignmentCreate) -> list[ExamAssignment]:
    exam = await get_exam(db, user, exam_id)
    if not can_edit(user, exam):
        raise Forbidden("Назначать экзамен может только владелец или администратор")
    if data.user_ids:
        found = set((await db.execute(select(User.id).where(User.id.in_(data.user_ids), User.organization_id == user.organization_id))).scalars().all())
        if found != set(data.user_ids):
            raise ValidationFailed("Пользователи не найдены", details={"missing": sorted(set(data.user_ids) - found)})
    common = data.model_dump(exclude={"user_ids", "group_ids"})
    out: list[ExamAssignment] = []
    for uid in data.user_ids:
        a = ExamAssignment(organization_id=user.organization_id, exam_id=exam.id, user_id=uid, assigned_by=user.id, **common)
        db.add(a)
        out.append(a)
    for gid in data.group_ids:
        a = ExamAssignment(organization_id=user.organization_id, exam_id=exam.id, group_id=gid, assigned_by=user.id, **common)
        db.add(a)
        out.append(a)
    await db.flush()
    await write_audit(db, action="exam.assign", object_type="exam", object_id=exam.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, new_values={"users": data.user_ids, "groups": data.group_ids, "accommodations": data.accommodations}, ip=user.ip)
    return out


async def list_assignments(db: AsyncSession, user: CurrentUser, exam_id: str) -> list[ExamAssignment]:
    await get_exam(db, user, exam_id)
    return list((await db.execute(select(ExamAssignment).where(ExamAssignment.exam_id == exam_id).order_by(ExamAssignment.created_at))).scalars().all())


async def deactivate_assignment(db: AsyncSession, user: CurrentUser, exam_id: str, assignment_id: str) -> None:
    exam = await get_exam(db, user, exam_id)
    if not can_edit(user, exam):
        raise Forbidden("Недостаточно прав")
    a = (await db.execute(select(ExamAssignment).where(ExamAssignment.id == assignment_id, ExamAssignment.exam_id == exam_id))).scalar_one_or_none()
    if a is None:
        raise NotFound("Назначение не найдено")
    a.is_active = False
    db.add(a)
    await write_audit(db, action="exam.unassign", object_type="exam_assignment", object_id=a.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, ip=user.ip)


async def assignments_for_user(db: AsyncSession, exam_id: str, user_id: str) -> list[ExamAssignment]:
    group_ids = select(GroupMember.group_id).where(GroupMember.user_id == user_id)
    stmt = select(ExamAssignment).where(ExamAssignment.exam_id == exam_id, ExamAssignment.is_active.is_(True), (ExamAssignment.user_id == user_id) | (ExamAssignment.group_id.in_(group_ids)))
    return list((await db.execute(stmt)).scalars().all())


def effective_window(exam: Exam, assignments: list[ExamAssignment]) -> tuple[datetime | None, datetime | None, int, int]:
    """Окно, попытки и доп. время с учётом назначений (персональное назначение приоритетнее группового)."""
    personal = [a for a in assignments if a.user_id]
    chosen = personal or assignments
    start = exam.window_start
    end = exam.window_end
    attempts = exam.max_attempts
    extra = 0
    for a in chosen:
        if a.window_start:
            start = a.window_start
        if a.window_end:
            end = a.window_end
        if a.max_attempts:
            attempts = a.max_attempts
        extra = max(extra, a.extra_time_minutes or 0)
    return start, end, attempts, extra


async def student_view(db: AsyncSession, user: CurrentUser, exam: Exam) -> dict[str, Any]:
    now = utcnow()
    assignments = await assignments_for_user(db, exam.id, user.id)
    start, end, attempts, _extra = effective_window(exam, assignments)
    sessions = list((await db.execute(select(ExamSession).where(ExamSession.exam_id == exam.id, ExamSession.user_id == user.id).order_by(ExamSession.attempt_no))).scalars().all())
    active = next((s for s in sessions if s.status not in (SessionStatus.COMPLETED, SessionStatus.TERMINATED)), None)
    used = len([s for s in sessions if s.status in (SessionStatus.COMPLETED, SessionStatus.TERMINATED)])
    reason = None
    if not assignments:
        reason = "not_assigned"
    elif exam.status != ExamStatus.PUBLISHED:
        reason = "not_published"
    elif start and now < start:
        reason = "window_not_started"
    elif end and now > end and active is None:
        reason = "window_closed"
    elif active is None and used >= attempts:
        reason = "no_attempts_left"
    return {
        "id": exam.id, "title": exam.title, "description": exam.description, "instructions": exam.instructions, "rules_text": exam.rules_text, "course_id": exam.course_id,
        "status": exam.status, "window_start": start, "window_end": end, "duration_minutes": exam.duration_minutes, "max_attempts": attempts, "attempts_used": used,
        "attempts_left": max(0, attempts - used), "proctoring_mode": exam.proctoring_mode, "allowed_materials": exam.allowed_materials, "allowed_urls": exam.allowed_urls,
        "results_visibility": exam.results_visibility, "appeals_enabled": exam.appeals_enabled,
        "requirements": {"require_identity": exam.require_identity, "require_screen_share": exam.require_screen_share, "require_fullscreen": exam.require_fullscreen, "require_camera": exam.require_camera, "require_mic": exam.require_mic, "block_copy_paste": exam.block_copy_paste, "lockdown_level": exam.lockdown_level},
        "question_count": exam_question_count(exam), "active_session_id": active.id if active else None, "can_start": reason is None, "reason": reason, "server_time": now,
    }


async def available_for_student(db: AsyncSession, user: CurrentUser) -> list[dict[str, Any]]:
    group_ids = select(GroupMember.group_id).where(GroupMember.user_id == user.id)
    exam_ids = select(ExamAssignment.exam_id).where(ExamAssignment.organization_id == user.organization_id, ExamAssignment.is_active.is_(True), (ExamAssignment.user_id == user.id) | (ExamAssignment.group_id.in_(group_ids)))
    exams = (await db.execute(select(Exam).options(*EXAM_LOAD).where(Exam.id.in_(exam_ids), Exam.status == ExamStatus.PUBLISHED).order_by(Exam.window_start))).scalars().all()
    return [await student_view(db, user, e) for e in exams]


# ------------------------------------------------------------------- results
async def exam_sessions(db: AsyncSession, user: CurrentUser, exam_id: str, *, status: str | None = None) -> list[ExamSession]:
    await get_exam(db, user, exam_id)
    stmt = select(ExamSession).where(ExamSession.exam_id == exam_id)
    if status:
        stmt = stmt.where(ExamSession.status == status)
    return list((await db.execute(stmt.order_by(ExamSession.created_at.desc()))).scalars().all())


async def results_rows(db: AsyncSession, user: CurrentUser, exam_id: str) -> list[dict[str, Any]]:
    exam = await get_exam(db, user, exam_id)
    stmt = select(ExamSession, User).join(User, User.id == ExamSession.user_id).where(ExamSession.exam_id == exam.id).order_by(User.full_name, ExamSession.attempt_no)
    rows = (await db.execute(stmt)).all()
    confirmed = dict((await db.execute(select(Incident.session_id, func.count()).where(Incident.exam_id == exam.id, Incident.status == "CONFIRMED").group_by(Incident.session_id))).all())
    out = []
    for s, u in rows:
        percent = (s.score / s.max_score * 100) if s.score is not None and s.max_score else None
        passed = None if percent is None or exam.pass_score_percent is None else percent >= exam.pass_score_percent
        if s.annulled:
            passed = False
        out.append({
            "session_id": s.id, "user_id": u.id, "full_name": u.full_name, "student_id": u.student_id, "attempt_no": s.attempt_no, "status": s.status.value,
            "score": s.score, "max_score": s.max_score, "percent": round(percent, 2) if percent is not None else None, "passed": passed, "grading_status": s.grading_status.value,
            "risk_score": s.risk_score, "risk_level": s.risk_level, "confirmed_incidents": int(confirmed.get(s.id, 0)), "started_at": s.started_at, "completed_at": s.completed_at, "results_released_at": s.results_released_at,
            # AI-вердикт OpenProctorAI и решение человека (ADR-022); аннулированный результат не считается сданным
            "verdict": s.verdict, "verdict_override": s.verdict_override, "override_reason": s.override_reason, "override_at": s.override_at, "ai_summary": s.ai_summary, "annulled": s.annulled,
        })
    return out


async def release_results(db: AsyncSession, user: CurrentUser, exam_id: str, session_ids: list[str] | None = None) -> int:
    exam = await get_exam(db, user, exam_id)
    if not can_edit(user, exam):
        raise Forbidden("Публиковать результаты может только владелец или администратор")
    stmt = select(ExamSession).where(ExamSession.exam_id == exam.id, ExamSession.status == SessionStatus.COMPLETED)
    if session_ids:
        stmt = stmt.where(ExamSession.id.in_(session_ids))
    now = utcnow()
    n = 0
    for s in (await db.execute(stmt)).scalars().all():
        if s.results_released_at is None:
            s.results_released_at = now
            db.add(s)
            n += 1
    await write_audit(db, action="exam.results.release", object_type="exam", object_id=exam.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, details={"released": n, "session_ids": session_ids}, ip=user.ip)
    return n


async def grading_queue(db: AsyncSession, user: CurrentUser, exam_id: str) -> list[dict[str, Any]]:
    exam = await get_exam(db, user, exam_id)
    stmt = (
        select(StudentAnswer, ExamSession, User, Question)
        .join(ExamSession, ExamSession.id == StudentAnswer.session_id)
        .join(User, User.id == ExamSession.user_id)
        .join(Question, Question.id == StudentAnswer.question_id)
        .where(ExamSession.exam_id == exam.id, StudentAnswer.grading_status == "PENDING_MANUAL")
        .order_by(ExamSession.completed_at)
    )
    return [
        {"session_id": s.id, "user_id": u.id, "full_name": u.full_name, "question_id": q.id, "question_type": q.question_type.value, "question_text": q.text, "answer": a.answer, "max_points": a.max_points, "manual_score": a.manual_score, "grader_comment": a.grader_comment, "grading_status": a.grading_status.value}
        for a, s, u, q in (await db.execute(stmt)).all()
    ]


async def exam_stats(db: AsyncSession, user: CurrentUser, exam_id: str) -> dict[str, Any]:
    exam = await get_exam(db, user, exam_id)
    sessions = list((await db.execute(select(ExamSession).where(ExamSession.exam_id == exam.id))).scalars().all())
    assigned_users = set((await db.execute(select(ExamAssignment.user_id).where(ExamAssignment.exam_id == exam.id, ExamAssignment.is_active.is_(True), ExamAssignment.user_id.is_not(None)))).scalars().all())
    group_ids = [g for g in (await db.execute(select(ExamAssignment.group_id).where(ExamAssignment.exam_id == exam.id, ExamAssignment.is_active.is_(True), ExamAssignment.group_id.is_not(None)))).scalars().all()]
    if group_ids:
        assigned_users |= set((await db.execute(select(GroupMember.user_id).where(GroupMember.group_id.in_(group_ids)))).scalars().all())
    completed = [s for s in sessions if s.status == SessionStatus.COMPLETED]
    scores = [s.score / s.max_score * 100 for s in completed if s.score is not None and s.max_score]
    buckets = [0] * 10
    for p in scores:
        buckets[min(9, int(p // 10))] += 1
    risk_dist: dict[str, int] = {"low": 0, "medium": 0, "high": 0}
    for s in sessions:
        risk_dist[s.risk_level] = risk_dist.get(s.risk_level, 0) + 1
    inc = dict((await db.execute(select(Incident.incident_type, func.count()).where(Incident.exam_id == exam.id).group_by(Incident.incident_type))).all())
    # качество вопросов
    qrows = (await db.execute(select(StudentAnswer.question_id, func.count(), func.avg(func.coalesce(StudentAnswer.manual_score, StudentAnswer.auto_score) / StudentAnswer.max_points)).join(ExamSession, ExamSession.id == StudentAnswer.session_id).where(ExamSession.exam_id == exam.id, ExamSession.status == SessionStatus.COMPLETED).group_by(StudentAnswer.question_id))).all()
    qtext = {q.id: q.text for s in exam.sections for sq in s.questions if (q := sq.question)}
    pass_rate = None
    if scores and exam.pass_score_percent is not None:
        pass_rate = round(sum(1 for p in scores if p >= exam.pass_score_percent) / len(scores), 4)
    return {
        "exam_id": exam.id, "assigned": len(assigned_users), "sessions_total": len(sessions), "completed": len(completed),
        "in_progress": len([s for s in sessions if s.status in (SessionStatus.IN_PROGRESS, SessionStatus.TEMP_OFFLINE)]),
        "terminated": len([s for s in sessions if s.status == SessionStatus.TERMINATED]),
        "mean_score": round(statistics.mean(scores), 2) if scores else None, "median_score": round(statistics.median(scores), 2) if scores else None,
        "max_score": exam_max_score(exam), "pass_rate": pass_rate,
        "score_distribution": [{"bucket": f"{i * 10}-{i * 10 + 10}", "count": c} for i, c in enumerate(buckets)],
        "risk_distribution": risk_dist, "incidents_by_type": {k: int(v) for k, v in inc.items()},
        "questions": [{"question_id": qid, "text": qtext.get(qid, "")[:120], "attempts": int(n), "mean_ratio": round(float(avg), 4) if avg is not None else None} for qid, n, avg in qrows],
    }


__all__ = ["ProctoringEvent"]

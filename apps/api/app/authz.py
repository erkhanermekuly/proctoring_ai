"""Авторизация внутри организации.

Permission отвечает на вопрос «что можно делать», область (scope) — «с чем».
Преподаватель видит только экзамены, которыми владеет или к которым назначен
(``exam_staff``). Роли надзора (``exams.oversee``: проктор, экзаменационная комиссия,
администратор) видят все экзамены организации. Чужие объекты возвращают 404, чтобы не
раскрывать их существование.

Управлять экзаменом (изменять, публиковать, назначать, оценивать, смотреть результаты)
может только владелец, сотрудник с ролью TEACHER или надзорная роль; сотрудник-проктор
видит экзамен только для наблюдения (403 ``EXAM_MANAGE_FORBIDDEN``).

Банки вопросов видит и изменяет их автор и надзорные роли; остальным — 404.
"""

from fastapi import HTTPException, status
from sqlalchemy import ColumnElement, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import raiseload, selectinload

from app.dependencies import Principal
from app.errors import api_error
from app.models import (
    Exam,
    ExamAssignment,
    ExamSession,
    ExamStaff,
    ExamStaffRole,
    Group,
    ProctoringIncident,
    Question,
    QuestionBank,
    UserGroup,
)

OVERSEE_PERMISSION = "exams.oversee"
# Блокировка нужна ради текущего состояния строки. Без populate_existing SQLAlchemy вернул бы
# объект, прочитанный этим же запросом до блокировки: завершённая тем временем попытка
# выглядела бы незавершённой.
LOCKED_READ = {"populate_existing": True}


NOT_FOUND_CODES = {
    "Exam not found": "EXAM_NOT_FOUND",
    "Session not found": "SESSION_NOT_FOUND",
    "Incident not found": "INCIDENT_NOT_FOUND",
}


def not_found(detail: str) -> HTTPException:
    """404 в едином формате ошибок (код + англоязычное сообщение)."""
    return api_error(status.HTTP_404_NOT_FOUND, NOT_FOUND_CODES.get(detail, "NOT_FOUND"), detail)


def manage_forbidden() -> HTTPException:
    return api_error(
        status.HTTP_403_FORBIDDEN,
        "EXAM_MANAGE_FORBIDDEN",
        "Only the exam owner, exam teachers or oversight roles may manage this exam",
    )


def accessible_exam_filter(principal: Principal) -> ColumnElement[bool]:
    """SQL-условие «экзамен доступен principal» для запросов по Exam."""
    in_organization = Exam.organization_id == principal.organization_id
    if OVERSEE_PERMISSION in principal.permissions:
        return in_organization
    staffed = select(ExamStaff.exam_id).where(ExamStaff.user_id == principal.user.id)
    return in_organization & or_(Exam.created_by == principal.user.id, Exam.id.in_(staffed))


def manageable_exam_filter(principal: Principal) -> ColumnElement[bool]:
    """SQL-условие «principal может управлять экзаменом»: владелец, TEACHER-сотрудник, надзор."""
    in_organization = Exam.organization_id == principal.organization_id
    if OVERSEE_PERMISSION in principal.permissions:
        return in_organization
    teaching = select(ExamStaff.exam_id).where(
        ExamStaff.user_id == principal.user.id, ExamStaff.role == ExamStaffRole.TEACHER
    )
    return in_organization & or_(Exam.created_by == principal.user.id, Exam.id.in_(teaching))


def accessible_group_filter(principal: Principal) -> ColumnElement[bool]:
    """SQL-условие «группа видна principal в отчётах и журнале»: надзору — все группы
    организации, остальным — свои группы и группы студентов, назначенных на экзамены,
    которыми principal управляет."""
    in_organization = Group.organization_id == principal.organization_id
    if OVERSEE_PERMISSION in principal.permissions:
        return in_organization
    assigned_students = (
        select(ExamAssignment.student_id)
        .join(Exam, Exam.id == ExamAssignment.exam_id)
        .where(manageable_exam_filter(principal))
    )
    member_groups = select(UserGroup.group_id).where(UserGroup.user_id.in_(assigned_students))
    return in_organization & or_(Group.owner_id == principal.user.id, Group.id.in_(member_groups))


async def can_manage_exam(db: AsyncSession, principal: Principal, exam: Exam) -> bool:
    if exam.organization_id != principal.organization_id:
        return False
    if OVERSEE_PERMISSION in principal.permissions or exam.created_by == principal.user.id:
        return True
    role = await db.scalar(
        select(ExamStaff.role).where(
            ExamStaff.exam_id == exam.id, ExamStaff.user_id == principal.user.id
        )
    )
    return role == ExamStaffRole.TEACHER


async def managed_exam_ids(db: AsyncSession, principal: Principal, exams: list[Exam]) -> set[str]:
    """Какие из уже доступных экзаменов principal может изменять (один запрос на список)."""
    exams = [exam for exam in exams if exam.organization_id == principal.organization_id]
    if OVERSEE_PERMISSION in principal.permissions:
        return {exam.id for exam in exams}
    owned = {exam.id for exam in exams if exam.created_by == principal.user.id}
    others = [exam.id for exam in exams if exam.id not in owned]
    if not others:
        return owned
    teaching = await db.scalars(
        select(ExamStaff.exam_id).where(
            ExamStaff.user_id == principal.user.id,
            ExamStaff.role == ExamStaffRole.TEACHER,
            ExamStaff.exam_id.in_(others),
        )
    )
    return owned | set(teaching)


async def authorize_exam(
    db: AsyncSession,
    principal: Principal,
    exam_id: str,
    *,
    load_questions: bool = False,
    lock: bool = False,
    manage: bool = False,
) -> Exam:
    """Экзамен в области principal; ``manage=True`` требует права управления (иначе 403)."""
    statement = select(Exam).where(Exam.id == exam_id, accessible_exam_filter(principal))
    # Без load_questions вопросы не нужны: selectin-загрузка всех вопросов и вариантов
    # экзамена на каждую проверку доступа (мониторинг, отчёты, назначения) — лишние запросы.
    statement = statement.options(
        selectinload(Exam.questions).selectinload(Question.options)
        if load_questions
        else raiseload(Exam.questions)
    )
    if lock:
        statement = statement.with_for_update().execution_options(**LOCKED_READ)
    exam = await db.scalar(statement)
    if exam is None:
        raise not_found("Exam not found")
    if manage and not await can_manage_exam(db, principal, exam):
        raise manage_forbidden()
    return exam


async def authorize_session(
    db: AsyncSession,
    principal: Principal,
    session_id: str,
    *,
    lock: bool = False,
    manage: bool = False,
) -> ExamSession:
    """Сессия доступна сотруднику, если доступен её экзамен.

    ``manage=True`` (оценивание, результаты) дополнительно требует права управления
    экзаменом: сотрудник-проктор получает 403.
    """
    statement = (
        select(ExamSession)
        .join(Exam, Exam.id == ExamSession.exam_id)
        .where(
            ExamSession.id == session_id,
            ExamSession.organization_id == principal.organization_id,
            accessible_exam_filter(principal),
        )
    )
    if lock:
        statement = statement.with_for_update(of=ExamSession).execution_options(**LOCKED_READ)
    session = await db.scalar(statement)
    if session is None:
        raise not_found("Session not found")
    if manage:
        exam = await db.get(Exam, session.exam_id, options=[raiseload(Exam.questions)])
        if exam is None or not await can_manage_exam(db, principal, exam):
            raise manage_forbidden()
    return session


async def authorize_incident(
    db: AsyncSession, principal: Principal, incident_id: str, *, lock: bool = False
) -> ProctoringIncident:
    statement = (
        select(ProctoringIncident)
        .join(ExamSession, ExamSession.id == ProctoringIncident.session_id)
        .join(Exam, Exam.id == ExamSession.exam_id)
        .where(
            ProctoringIncident.id == incident_id,
            ProctoringIncident.organization_id == principal.organization_id,
            accessible_exam_filter(principal),
        )
    )
    if lock:
        statement = statement.with_for_update(of=ProctoringIncident).execution_options(
            **LOCKED_READ
        )
    incident = await db.scalar(statement)
    if incident is None:
        raise not_found("Incident not found")
    return incident


async def owned_session(
    db: AsyncSession, session_id: str, principal: Principal, *, lock: bool = False
) -> ExamSession:
    """Сессия самого студента."""
    statement = select(ExamSession).where(
        ExamSession.id == session_id,
        ExamSession.organization_id == principal.organization_id,
        ExamSession.student_id == principal.user.id,
    )
    if lock:
        statement = statement.with_for_update().execution_options(**LOCKED_READ)
    session = await db.scalar(statement)
    if session is None:
        raise not_found("Session not found")
    return session


# --- Банки вопросов -------------------------------------------------------------------------


def accessible_bank_filter(principal: Principal) -> ColumnElement[bool]:
    """Банк доступен автору и надзорным ролям своей организации."""
    in_organization = QuestionBank.organization_id == principal.organization_id
    if OVERSEE_PERMISSION in principal.permissions:
        return in_organization
    return in_organization & (QuestionBank.created_by == principal.user.id)


def bank_not_found() -> HTTPException:
    return api_error(status.HTTP_404_NOT_FOUND, "QUESTION_BANK_NOT_FOUND", "Bank not found")


def question_not_found() -> HTTPException:
    return api_error(status.HTTP_404_NOT_FOUND, "QUESTION_NOT_FOUND", "Question not found")


async def authorize_bank(
    db: AsyncSession, principal: Principal, bank_id: str, *, lock: bool = False
) -> QuestionBank:
    statement = select(QuestionBank).where(
        QuestionBank.id == bank_id, accessible_bank_filter(principal)
    )
    if lock:
        statement = statement.with_for_update().execution_options(**LOCKED_READ)
    bank = await db.scalar(statement)
    if bank is None:
        raise bank_not_found()
    return bank


async def authorize_question(
    db: AsyncSession, principal: Principal, question_id: str, *, lock: bool = False
) -> Question:
    """Вопрос из доступного банка (правильные ответы видят только автор банка и надзор)."""
    statement = (
        select(Question)
        .join(QuestionBank, QuestionBank.id == Question.bank_id)
        .where(Question.id == question_id, accessible_bank_filter(principal))
    )
    if lock:
        statement = statement.with_for_update(of=Question).execution_options(**LOCKED_READ)
    question = await db.scalar(statement)
    if question is None:
        raise question_not_found()
    return question

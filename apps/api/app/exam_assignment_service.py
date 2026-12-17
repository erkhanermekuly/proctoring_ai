"""Правила назначений экзамена: приспособления, состав групп, представление строк."""

from typing import Any

from pydantic import ValidationError
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import raiseload

from app.authz import authorize_exam
from app.dependencies import Principal
from app.errors import api_error
from app.groups_api import group_member_ids
from app.models import (
    Exam,
    ExamAssignment,
    ExamSession,
    ExamStatus,
    Group,
    Role,
    User,
    UserGroup,
    UserStatus,
)
from app.schemas_exams import AssignmentSessionRef, ExamAssignmentRow, GroupRef
from app.session_rules import Accommodations, attempt_limit


def validated_accommodations(raw: dict[str, Any] | None) -> dict[str, Any] | None:
    """Схема session_rules.Accommodations; пустые приспособления хранятся как NULL."""
    if raw is None:
        return None
    try:
        parsed = Accommodations.model_validate(raw)
    except ValidationError as exc:
        raise api_error(
            422,
            "ACCOMMODATIONS_INVALID",
            "Accommodations are invalid",
            errors=[
                {"field": ".".join(str(part) for part in item["loc"]), "message": item["msg"]}
                for item in exc.errors()[:10]
            ],
        ) from exc
    detectors = sorted(set(parsed.disabled_detectors))
    note = (parsed.note or "").strip() or None
    if not detectors and note is None:
        return None
    return {"disabled_detectors": detectors, "note": note}


def ensure_assignable(exam: Exam) -> None:
    if exam.status == ExamStatus.ARCHIVED:
        raise api_error(409, "EXAM_ARCHIVED", "Archived exams cannot be assigned")


async def students_with_role(
    db: AsyncSession, organization_id: str, user_ids: set[str]
) -> set[str]:
    if not user_ids:
        return set()
    return set(
        await db.scalars(
            select(User.id)
            .join(User.roles)
            .where(
                User.id.in_(user_ids),
                User.organization_id == organization_id,
                Role.code == "STUDENT",
            )
        )
    )


async def group_students(db: AsyncSession, organization_id: str, group_ids: set[str]) -> set[str]:
    """Активные участники групп с ролью STUDENT (сотрудники в группах пропускаются)."""
    if not group_ids:
        return set()
    found = set(
        await db.scalars(
            select(Group.id).where(
                Group.id.in_(group_ids), Group.organization_id == organization_id
            )
        )
    )
    missing = sorted(group_ids - found)
    if missing:
        raise api_error(422, "UNKNOWN_GROUPS", "Some groups do not exist", group_ids=missing)
    # Состав групп — общий помощник домена групп (F1); здесь — только активные студенты.
    members = set(await group_member_ids(db, organization_id, sorted(group_ids)))
    if not members:
        return set()
    return set(
        await db.scalars(
            select(User.id)
            .join(User.roles)
            .where(
                User.id.in_(members),
                User.organization_id == organization_id,
                User.status == UserStatus.ACTIVE,
                Role.code == "STUDENT",
            )
        )
    )


async def build_rows(
    db: AsyncSession, rows: list[tuple[ExamAssignment, str, str]]
) -> list[ExamAssignmentRow]:
    if not rows:
        return []
    student_ids = [assignment.student_id for assignment, _, _ in rows]
    assignment_ids = [assignment.id for assignment, _, _ in rows]
    groups: dict[str, list[GroupRef]] = {}
    for user_id, group_id, group_name in (
        await db.execute(
            select(UserGroup.user_id, Group.id, Group.name)
            .join(Group, Group.id == UserGroup.group_id)
            .where(UserGroup.user_id.in_(student_ids))
            .order_by(Group.name)
        )
    ).all():
        groups.setdefault(user_id, []).append(GroupRef(id=group_id, name=group_name))
    exam = await db.get(Exam, rows[0][0].exam_id, options=[raiseload(Exam.questions)])
    sessions: dict[str, list[ExamSession]] = {}
    for session in await db.scalars(
        select(ExamSession)
        .where(ExamSession.assignment_id.in_(assignment_ids))
        .order_by(ExamSession.attempt_number)
    ):
        sessions.setdefault(session.assignment_id, []).append(session)
    result: list[ExamAssignmentRow] = []
    for assignment, full_name, email in rows:
        attempts = sessions.get(assignment.id, [])
        last = attempts[-1] if attempts else None
        result.append(
            ExamAssignmentRow(
                id=assignment.id,
                exam_id=assignment.exam_id,
                student_id=assignment.student_id,
                student_name=full_name,
                student_email=email,
                groups=groups.get(assignment.student_id, []),
                attempts_used=len(attempts),
                last_session=(
                    AssignmentSessionRef(
                        id=last.id,
                        attempt_number=last.attempt_number,
                        status=last.status,
                        grading_status=last.grading_status,
                        submitted_at=last.submitted_at,
                    )
                    if last
                    else None
                ),
                extra_time_minutes=int(assignment.extra_time_minutes or 0),
                accommodations=assignment.accommodations_json,
                assigned_at=assignment.assigned_at,
                assigned_by=assignment.assigned_by,
                extra_attempts=int(assignment.extra_attempts or 0),
                attempts_allowed=attempt_limit(exam, assignment) if exam else 1,
                access_until=assignment.access_until,
            )
        )
    return result


async def editable_assignment(
    db: AsyncSession, principal: Principal, exam_id: str, assignment_id: str
) -> ExamAssignment:
    exam = await authorize_exam(db, principal, exam_id, lock=True, manage=True)
    ensure_assignable(exam)
    assignment = await db.scalar(
        select(ExamAssignment)
        .where(ExamAssignment.id == assignment_id, ExamAssignment.exam_id == exam_id)
        .with_for_update()
    )
    if assignment is None:
        raise api_error(404, "ASSIGNMENT_NOT_FOUND", "Assignment not found")
    sessions = await db.scalar(
        select(func.count(ExamSession.id)).where(ExamSession.assignment_id == assignment_id)
    )
    if sessions:
        raise api_error(
            409,
            "ASSIGNMENT_HAS_SESSIONS",
            "The student has already started this exam",
            sessions=int(sessions),
        )
    return assignment

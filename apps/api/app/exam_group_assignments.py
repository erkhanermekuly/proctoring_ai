"""Назначение экзамена группе как постоянная связь.

При назначении группе сохраняется связь «экзамен ↔ группа» (exam_group_assignments). Когда студента
добавляют в группу (вручную, при создании или импорте), он автоматически получает назначения всех
неархивных экзаменов этой группы с теми же условиями (доп. время, приспособления). Преподавателю
не нужно открывать доступ каждому студенту отдельно.
"""

from collections.abc import Iterable
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import (
    Exam,
    ExamAssignment,
    ExamGroupAssignment,
    ExamStatus,
    Group,
    Role,
    User,
    UserGroup,
    UserStatus,
)
from app.schemas_exams import ExamGroupAssignmentRow


async def link_exam_groups(
    db: AsyncSession,
    *,
    organization_id: str,
    exam_id: str,
    group_ids: Iterable[str],
    actor_id: str,
    extra_time_minutes: int,
    accommodations: dict[str, Any] | None,
) -> None:
    """Запоминает группы экзамена; повторное назначение обновляет условия для новых участников."""
    wanted = set(group_ids)
    if not wanted:
        return
    existing = {
        link.group_id: link
        for link in await db.scalars(
            select(ExamGroupAssignment).where(
                ExamGroupAssignment.exam_id == exam_id,
                ExamGroupAssignment.group_id.in_(wanted),
            )
        )
    }
    for group_id in sorted(wanted):
        link = existing.get(group_id)
        if link is None:
            db.add(
                ExamGroupAssignment(
                    organization_id=organization_id,
                    exam_id=exam_id,
                    group_id=group_id,
                    assigned_by=actor_id,
                    extra_time_minutes=extra_time_minutes,
                    accommodations_json=accommodations,
                )
            )
        else:
            link.assigned_by = actor_id
            link.extra_time_minutes = extra_time_minutes
            link.accommodations_json = accommodations


async def assign_group_exams(
    db: AsyncSession, organization_id: str, memberships: Iterable[tuple[str, str]]
) -> int:
    """Новые участники групп (пары user_id, group_id) получают экзамены своих групп.

    Назначаются только активные студенты и только неархивные экзамены; уже назначенные
    пропускаются. Возвращает число созданных назначений. Пользователи должны быть уже
    во flush-е (внешний ключ)."""
    pairs = {(user_id, group_id) for user_id, group_id in memberships}
    if not pairs:
        return 0
    group_ids = {group_id for _, group_id in pairs}
    links = list(
        await db.scalars(
            select(ExamGroupAssignment)
            .join(Exam, Exam.id == ExamGroupAssignment.exam_id)
            .where(
                ExamGroupAssignment.organization_id == organization_id,
                ExamGroupAssignment.group_id.in_(group_ids),
                Exam.status != ExamStatus.ARCHIVED,
            )
        )
    )
    if not links:
        return 0
    user_ids = {user_id for user_id, _ in pairs}
    students = set(
        await db.scalars(
            select(User.id)
            .join(User.roles)
            .where(
                User.id.in_(user_ids),
                User.organization_id == organization_id,
                User.status == UserStatus.ACTIVE,
                Role.code == "STUDENT",
            )
        )
    )
    if not students:
        return 0
    exam_ids = {link.exam_id for link in links}
    existing = set(
        await db.execute(
            select(ExamAssignment.exam_id, ExamAssignment.student_id).where(
                ExamAssignment.exam_id.in_(exam_ids), ExamAssignment.student_id.in_(students)
            )
        )
    )
    created = 0
    for link in sorted(links, key=lambda item: (item.exam_id, item.group_id)):
        for user_id, group_id in sorted(pairs):
            if group_id != link.group_id or user_id not in students:
                continue
            if (link.exam_id, user_id) in existing:
                continue
            existing.add((link.exam_id, user_id))
            db.add(
                ExamAssignment(
                    organization_id=organization_id,
                    exam_id=link.exam_id,
                    student_id=user_id,
                    assigned_by=link.assigned_by,
                    extra_time_minutes=link.extra_time_minutes,
                    accommodations_json=link.accommodations_json,
                )
            )
            created += 1
    return created


async def exam_group_rows(
    db: AsyncSession, organization_id: str, exam_id: str
) -> list[ExamGroupAssignmentRow]:
    """Группы экзамена со счётчиками: активных студентов в группе и назначенных из них."""
    links = (
        await db.execute(
            select(ExamGroupAssignment, Group.name, Group.code)
            .join(Group, Group.id == ExamGroupAssignment.group_id)
            .where(
                ExamGroupAssignment.exam_id == exam_id,
                ExamGroupAssignment.organization_id == organization_id,
            )
            .order_by(Group.name, Group.id)
        )
    ).all()
    if not links:
        return []
    group_ids = [link.group_id for link, _, _ in links]
    active_students = (
        select(UserGroup.group_id, UserGroup.user_id)
        .join(User, User.id == UserGroup.user_id)
        .join(User.roles)
        .where(
            UserGroup.group_id.in_(group_ids),
            User.organization_id == organization_id,
            User.status == UserStatus.ACTIVE,
            Role.code == "STUDENT",
        )
        .distinct()
        .subquery()
    )
    members = dict(
        (
            await db.execute(
                select(active_students.c.group_id, func.count()).group_by(
                    active_students.c.group_id
                )
            )
        ).all()
    )
    assigned = dict(
        (
            await db.execute(
                select(active_students.c.group_id, func.count())
                .join(
                    ExamAssignment,
                    (ExamAssignment.student_id == active_students.c.user_id)
                    & (ExamAssignment.exam_id == exam_id),
                )
                .group_by(active_students.c.group_id)
            )
        ).all()
    )
    return [
        ExamGroupAssignmentRow(
            group_id=link.group_id,
            name=name,
            code=code,
            member_count=int(members.get(link.group_id, 0)),
            assigned_count=int(assigned.get(link.group_id, 0)),
            extra_time_minutes=link.extra_time_minutes,
            accommodations=link.accommodations_json,
            assigned_at=link.assigned_at,
        )
        for link, name, code in links
    ]


async def unlink_exam_group(
    db: AsyncSession, organization_id: str, exam_id: str, group_id: str
) -> bool:
    """Снимает связь экзамена с группой; уже созданные назначения студентов не трогает."""
    link = await db.scalar(
        select(ExamGroupAssignment).where(
            ExamGroupAssignment.exam_id == exam_id,
            ExamGroupAssignment.group_id == group_id,
            ExamGroupAssignment.organization_id == organization_id,
        )
    )
    if link is None:
        return False
    await db.delete(link)
    return True

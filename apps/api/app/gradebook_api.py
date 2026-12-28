"""Журнал преподавателя: сводка по группе — студенты × экзамены (ТЗ §8).

Доступ — ``reports.read``. Видимые группы (``authz.accessible_group_filter``): надзору — все
группы организации, остальным — свои группы и группы студентов, назначенных на экзамены,
которыми пользователь управляет. Студенты, назначенные на такие экзамены поимённо и не
входящие ни в одну видимую группу, собраны в раздел «Без группы» (``UNGROUPED_ID``): иначе их
результатов в журнале не было бы совсем. Столбцы — опубликованные и архивные экзамены, которыми
пользователь управляет и на которые назначен хотя бы один участник группы (и назначенные
группе, и назначенные поимённо). Ячейка — лучшая завершённая попытка (наибольшая доля балла,
при равенстве — последняя), иначе идущая попытка, иначе «не начат». Балл виден сотруднику
независимо от ``results_visibility`` — это правило показа студенту. Оценка риска — сигнал
для проверки, не решение. Просмотр и экспорт записываются в журнал аудита.
"""

import csv
import io
from collections.abc import Iterable

from fastapi import APIRouter, Depends, Request, Response, status
from sqlalchemy import ColumnElement, Select, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.authz import accessible_group_filter, manageable_exam_filter
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.models import (
    Exam,
    ExamAssignment,
    ExamSession,
    ExamStatus,
    Group,
    SessionRisk,
    SessionStatus,
    User,
    UserGroup,
)
from app.reports_api import csv_safe
from app.schemas_exams import error_responses
from app.schemas_results import (
    GradebookCell,
    GradebookExam,
    GradebookGroupItem,
    GradebookGroupList,
    GradebookResponse,
    GradebookStudent,
)
from app.timeutils import utc_now

router = APIRouter(prefix="/gradebook", tags=["gradebook"])
FINISHED = frozenset({SessionStatus.COMPLETED, SessionStatus.TERMINATED})
COLUMN_EXAM_STATUSES = (ExamStatus.PUBLISHED, ExamStatus.ARCHIVED)
GROUP_ERRORS = error_responses({404: ["GROUP_NOT_FOUND"]})
# Раздел «Без группы»: не строка таблицы groups, а идентификатор в адресе журнала.
UNGROUPED_ID = "ungrouped"
UNGROUPED_NAME = "Без группы"


def group_not_found() -> Exception:
    return api_error(status.HTTP_404_NOT_FOUND, "GROUP_NOT_FOUND", "Group not found")


def score_fraction(session: ExamSession) -> float | None:
    if session.score_earned is None or session.score_possible is None:
        return None
    possible = float(session.score_possible)
    if possible <= 0:
        return None
    return max(0.0, min(1.0, float(session.score_earned) / possible))


def pick_attempt(sessions: list[ExamSession]) -> ExamSession:
    """Лучшая завершённая попытка (доля балла, затем время сдачи), иначе последняя открытая."""
    finished = [item for item in sessions if item.status in FINISHED]
    if finished:
        return max(
            finished,
            key=lambda item: (
                score_fraction(item) if score_fraction(item) is not None else -1.0,
                item.submitted_at or item.created_at,
            ),
        )
    return max(sessions, key=lambda item: (item.created_at, item.id))


def average(values: Iterable[float]) -> float | None:
    items = list(values)
    return round(sum(items) / len(items), 4) if items else None


def column_exam_filter(
    principal: Principal, member_ids: Select[tuple[str]]
) -> list[ColumnElement[bool]]:
    """Экзамены-столбцы: управляемые, опубликованные/архивные, назначенные участникам группы."""
    assigned = select(ExamAssignment.exam_id).where(ExamAssignment.student_id.in_(member_ids))
    return [
        manageable_exam_filter(principal),
        Exam.status.in_(COLUMN_EXAM_STATUSES),
        Exam.id.in_(assigned),
    ]


def ungrouped_member_ids(principal: Principal) -> Select[tuple[str]]:
    """Студенты, назначенные на экзамены-столбцы пользователя и не входящие ни в одну группу,
    которую он видит в журнале."""
    grouped = (
        select(UserGroup.user_id)
        .join(Group, Group.id == UserGroup.group_id)
        .where(accessible_group_filter(principal))
    )
    return (
        select(ExamAssignment.student_id)
        .join(Exam, Exam.id == ExamAssignment.exam_id)
        .where(
            manageable_exam_filter(principal),
            Exam.status.in_(COLUMN_EXAM_STATUSES),
            ExamAssignment.student_id.not_in(grouped),
        )
        .distinct()
    )


async def load_visible_group(db: AsyncSession, principal: Principal, group_id: str) -> Group | None:
    """Группа журнала; ``None`` — раздел «Без группы»."""
    if group_id == UNGROUPED_ID:
        return None
    group = await db.scalar(
        select(Group).where(Group.id == group_id, accessible_group_filter(principal))
    )
    if group is None:
        raise group_not_found()
    return group


def group_item(group: Group | None, members: int, exams: int) -> GradebookGroupItem:
    if group is None:
        return GradebookGroupItem(
            id=UNGROUPED_ID,
            name=UNGROUPED_NAME,
            code=None,
            member_count=members,
            exam_count=exams,
            kind="UNGROUPED",
        )
    return GradebookGroupItem(
        id=group.id, name=group.name, code=group.code, member_count=members, exam_count=exams
    )


async def ungrouped_counts(db: AsyncSession, principal: Principal) -> tuple[int, int]:
    """Сколько студентов без группы и сколько у них экзаменов-столбцов."""
    members = ungrouped_member_ids(principal).subquery()
    students = await db.scalar(select(func.count()).select_from(members)) or 0
    if not students:
        return 0, 0
    exams = await db.scalar(
        select(func.count(func.distinct(Exam.id))).where(
            *column_exam_filter(principal, ungrouped_member_ids(principal))
        )
    )
    return int(students), int(exams or 0)


@router.get("/groups", response_model=GradebookGroupList)
async def list_gradebook_groups(
    principal: Principal = Depends(require_permission("reports.read")),
    db: AsyncSession = Depends(get_db),
) -> GradebookGroupList:
    """Группы, по которым доступен журнал, с числом студентов и экзаменов-столбцов.

    Последним идёт раздел «Без группы», если есть студенты, назначенные поимённо.
    """
    groups = list(
        await db.scalars(
            select(Group).where(accessible_group_filter(principal)).order_by(Group.name, Group.id)
        )
    )
    loose_students, loose_exams = await ungrouped_counts(db, principal)
    loose = [group_item(None, loose_students, loose_exams)] if loose_students else []
    if not groups:
        return GradebookGroupList(items=loose)
    group_ids = [group.id for group in groups]
    members = dict(
        (
            await db.execute(
                select(UserGroup.group_id, func.count())
                .where(UserGroup.group_id.in_(group_ids))
                .group_by(UserGroup.group_id)
            )
        ).all()
    )
    exams = dict(
        (
            await db.execute(
                select(UserGroup.group_id, func.count(func.distinct(Exam.id)))
                .join(ExamAssignment, ExamAssignment.student_id == UserGroup.user_id)
                .join(Exam, Exam.id == ExamAssignment.exam_id)
                .where(
                    UserGroup.group_id.in_(group_ids),
                    manageable_exam_filter(principal),
                    Exam.status.in_(COLUMN_EXAM_STATUSES),
                )
                .group_by(UserGroup.group_id)
            )
        ).all()
    )
    return GradebookGroupList(
        items=[
            group_item(group, int(members.get(group.id, 0)), int(exams.get(group.id, 0)))
            for group in groups
        ]
        + loose
    )


async def build_gradebook(
    db: AsyncSession, principal: Principal, group: Group | None
) -> GradebookResponse:
    """Журнал группы; ``group=None`` — студенты без группы."""
    member_ids = (
        ungrouped_member_ids(principal)
        if group is None
        else select(UserGroup.user_id).where(UserGroup.group_id == group.id)
    )
    exams = list(
        await db.scalars(
            select(Exam)
            .where(*column_exam_filter(principal, member_ids))
            .order_by(Exam.starts_at, Exam.id)
        )
    )
    people = (
        await db.execute(
            select(User.id, User.full_name, User.email)
            .where(User.id.in_(member_ids))
            .order_by(User.full_name, User.id)
        )
    ).all()
    exam_ids = [exam.id for exam in exams]
    student_ids = [user_id for user_id, _, _ in people]
    assigned: set[tuple[str, str]] = set()
    attempts: dict[tuple[str, str], list[ExamSession]] = {}
    if exam_ids and student_ids:
        assigned = {
            (exam_id, student_id)
            for exam_id, student_id in (
                await db.execute(
                    select(ExamAssignment.exam_id, ExamAssignment.student_id).where(
                        ExamAssignment.exam_id.in_(exam_ids),
                        ExamAssignment.student_id.in_(student_ids),
                    )
                )
            ).all()
        }
        for session in await db.scalars(
            select(ExamSession)
            .where(ExamSession.exam_id.in_(exam_ids), ExamSession.student_id.in_(student_ids))
            .order_by(ExamSession.created_at, ExamSession.id)
        ):
            attempts.setdefault((session.exam_id, session.student_id), []).append(session)
    shown = {key: pick_attempt(items) for key, items in attempts.items()}
    risks: dict[str, float] = {}
    if shown:
        risks = {
            session_id: float(score)
            for session_id, score in (
                await db.execute(
                    select(SessionRisk.session_id, SessionRisk.score).where(
                        SessionRisk.session_id.in_([item.id for item in shown.values()])
                    )
                )
            ).all()
        }

    per_exam_fractions: dict[str, list[float]] = {exam.id: [] for exam in exams}
    per_exam_finished: dict[str, int] = dict.fromkeys(exam_ids, 0)
    students: list[GradebookStudent] = []
    for user_id, full_name, email in people:
        cells: list[GradebookCell] = []
        fractions: list[float] = []
        for exam in exams:
            key = (exam.id, user_id)
            session = shown.get(key)
            cell = cell_for(exam.id, session, key in assigned, len(attempts.get(key, ())), risks)
            if cell.state in FINISHED:
                per_exam_finished[exam.id] += 1
                if cell.fraction is not None:
                    fractions.append(cell.fraction)
                    per_exam_fractions[exam.id].append(cell.fraction)
            cells.append(cell)
        students.append(
            GradebookStudent(
                id=user_id,
                full_name=full_name,
                email=email,
                cells=cells,
                finished=sum(1 for cell in cells if cell.state in FINISHED),
                average_fraction=average(fractions),
            )
        )
    assigned_per_exam = {
        exam.id: sum(1 for student_id in student_ids if (exam.id, student_id) in assigned)
        for exam in exams
    }
    return GradebookResponse(
        group=group_item(group, len(people), len(exams)),
        generated_at=utc_now(),
        exams=[
            GradebookExam(
                id=exam.id,
                title=exam.title,
                status=exam.status,
                starts_at=exam.starts_at,
                ends_at=exam.ends_at,
                max_attempts=exam.max_attempts,
                assigned=assigned_per_exam[exam.id],
                finished=per_exam_finished[exam.id],
                average_fraction=average(per_exam_fractions[exam.id]),
            )
            for exam in exams
        ],
        students=students,
    )


def cell_for(
    exam_id: str,
    session: ExamSession | None,
    is_assigned: bool,
    attempt_count: int,
    risks: dict[str, float],
) -> GradebookCell:
    if session is None:
        return GradebookCell(
            exam_id=exam_id,
            state="NOT_STARTED" if is_assigned else "NOT_ASSIGNED",
            attempts=attempt_count,
            session_id=None,
            attempt_number=None,
            score_earned=None,
            score_possible=None,
            fraction=None,
            grading_status=None,
            submitted_at=None,
            risk_score=None,
        )
    finished = session.status in FINISHED
    fraction = score_fraction(session) if finished else None
    earned = float(session.score_earned) if finished and session.score_earned is not None else None
    possible = (
        float(session.score_possible) if finished and session.score_possible is not None else None
    )
    if not finished:
        state = "IN_PROGRESS"
    else:
        state = "COMPLETED" if session.status == SessionStatus.COMPLETED else "TERMINATED"
    return GradebookCell(
        exam_id=exam_id,
        state=state,
        attempts=attempt_count,
        session_id=session.id,
        attempt_number=session.attempt_number,
        score_earned=earned,
        score_possible=possible,
        fraction=round(fraction, 4) if fraction is not None else None,
        grading_status=session.grading_status if finished else None,
        submitted_at=session.submitted_at,
        risk_score=risks.get(session.id),
    )


@router.get("/groups/{group_id}", response_model=GradebookResponse, responses=GROUP_ERRORS)
async def group_gradebook(
    group_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("reports.read")),
    db: AsyncSession = Depends(get_db),
) -> GradebookResponse:
    group = await load_visible_group(db, principal, group_id)
    gradebook = await build_gradebook(db, principal, group)
    add_audit_log(
        db,
        request=request,
        action="report.gradebook_viewed",
        object_type="group",
        object_id=gradebook.group.id,
        organization_id=principal.organization_id,
        actor_id=principal.user.id,
        new_values={"exams": len(gradebook.exams), "students": len(gradebook.students)},
    )
    await db.commit()
    return gradebook


def percent_text(fraction: float | None) -> str:
    return "" if fraction is None else f"{round(fraction * 100, 1):g}"


def number_text(value: float | None) -> str:
    return "" if value is None else f"{value:g}"


def exam_column(exam: GradebookExam) -> str:
    return f"{exam.title} ({exam.starts_at:%Y-%m-%d})"


def gradebook_csv(gradebook: GradebookResponse) -> str:
    """CSV журнала: на экзамен — балл и процент; в конце — средний процент студента."""
    output = io.StringIO()
    writer = csv.writer(output)
    header = ["student_name", "student_email"]
    for exam in gradebook.exams:
        header.extend([csv_safe(exam_column(exam)), csv_safe(f"{exam_column(exam)} %")])
    header.append("average_percent")
    writer.writerow(header)
    for student in gradebook.students:
        row: list[object] = [csv_safe(student.full_name), csv_safe(student.email)]
        for cell in student.cells:
            row.extend([number_text(cell.score_earned), percent_text(cell.fraction)])
        row.append(percent_text(student.average_fraction))
        writer.writerow(row)
    return output.getvalue()


@router.get(
    "/groups/{group_id}/export.csv",
    response_class=Response,
    responses={
        200: {"content": {"text/csv": {}}, "description": "UTF-8 CSV with BOM"},
        **GROUP_ERRORS,
    },
)
async def export_group_gradebook(
    group_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("reports.read")),
    db: AsyncSession = Depends(get_db),
) -> Response:
    group = await load_visible_group(db, principal, group_id)
    gradebook = await build_gradebook(db, principal, group)
    add_audit_log(
        db,
        request=request,
        action="report.gradebook_exported",
        object_type="group",
        object_id=gradebook.group.id,
        organization_id=principal.organization_id,
        actor_id=principal.user.id,
        new_values={"format": "csv", "rows": len(gradebook.students)},
    )
    await db.commit()
    return Response(
        content="﻿" + gradebook_csv(gradebook),
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="gradebook-{gradebook.group.id}.csv"'
        },
    )

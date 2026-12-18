"""Назначения экзамена студентам и группам с приспособлениями (ТЗ §8, §27).

Назначать можно черновик и опубликованный экзамен; изменить или удалить назначение —
пока по нему нет попыток (приспособления фиксируются в снимке политики при создании
сессии). Список назначений с приспособлениями видят только управляющие экзаменом.
"""

from fastapi import APIRouter, Depends, Query, Request, Response, status
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.authz import OVERSEE_PERMISSION, authorize_exam
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.directory_api import resolve_students
from app.errors import api_error
from app.exam_assignment_service import (
    build_rows,
    editable_assignment,
    ensure_assignable,
    group_students,
    students_with_role,
    validated_accommodations,
)
from app.exam_group_assignments import exam_group_rows, link_exam_groups, unlink_exam_group
from app.models import (
    ExamAssignment,
    User,
)
from app.schemas import ExamAssignmentRequest, ExamAssignmentResponse
from app.schemas_exams import (
    ExamAssignmentPage,
    ExamAssignmentRow,
    ExamAssignmentUpdateRequest,
    ExamGroupAssignmentRow,
    error_responses,
)

router = APIRouter(tags=["exams"])
AUDIT_ID_LIMIT = 500


@router.get(
    "/exams/{exam_id}/assignments",
    response_model=ExamAssignmentPage,
    responses=error_responses({403: ["EXAM_MANAGE_FORBIDDEN"], 404: ["EXAM_NOT_FOUND"]}),
)
async def list_assignments(
    exam_id: str,
    q: str | None = Query(default=None, max_length=200),
    limit: int = Query(default=200, ge=1, le=2000),
    offset: int = Query(default=0, ge=0),
    principal: Principal = Depends(require_permission("exams.manage", OVERSEE_PERMISSION)),
    db: AsyncSession = Depends(get_db),
) -> ExamAssignmentPage:
    exam = await authorize_exam(db, principal, exam_id, manage=True)
    rows = (
        await db.execute(
            select(ExamAssignment, User.full_name, User.email)
            .join(User, User.id == ExamAssignment.student_id)
            .where(ExamAssignment.exam_id == exam.id)
            .order_by(User.full_name, User.id)
        )
    ).all()
    needle = (q or "").strip().casefold()
    matched = [
        (assignment, full_name, email)
        for assignment, full_name, email in rows
        if not needle or needle in f"{full_name} {email}".casefold()
    ]
    page = matched[offset : offset + limit]
    return ExamAssignmentPage(
        items=await build_rows(db, page), total=len(matched), limit=limit, offset=offset
    )


@router.get(
    "/exams/{exam_id}/assignments/groups",
    response_model=list[ExamGroupAssignmentRow],
    responses=error_responses({403: ["EXAM_MANAGE_FORBIDDEN"], 404: ["EXAM_NOT_FOUND"]}),
)
async def list_assignment_groups(
    exam_id: str,
    principal: Principal = Depends(require_permission("exams.manage", OVERSEE_PERMISSION)),
    db: AsyncSession = Depends(get_db),
) -> list[ExamGroupAssignmentRow]:
    """Группы, которым назначен экзамен (постоянные связи), со счётчиками студентов."""
    exam = await authorize_exam(db, principal, exam_id, manage=True)
    return await exam_group_rows(db, principal.organization_id, exam.id)


@router.delete(
    "/exams/{exam_id}/assignments/groups/{group_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    responses=error_responses(
        {
            403: ["EXAM_MANAGE_FORBIDDEN"],
            404: ["EXAM_NOT_FOUND", "GROUP_ASSIGNMENT_NOT_FOUND"],
        }
    ),
)
async def delete_assignment_group(
    exam_id: str,
    group_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("exams.manage")),
    db: AsyncSession = Depends(get_db),
) -> Response:
    """Снимает назначение с группы: новые участники группы экзамен больше не получают.
    Назначения уже добавленных студентов сохраняются (их снимают по одному)."""
    organization_id, actor_id = principal.organization_id, principal.user.id
    exam = await authorize_exam(db, principal, exam_id, lock=True, manage=True)
    if not await unlink_exam_group(db, organization_id, exam.id, group_id):
        raise api_error(404, "GROUP_ASSIGNMENT_NOT_FOUND", "The exam is not assigned to this group")
    add_audit_log(
        db,
        request=request,
        action="exam.group_unassigned",
        object_type="exam",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=exam.id,
        old_values={"group_id": group_id},
    )
    await db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post(
    "/exams/{exam_id}/assignments",
    response_model=list[ExamAssignmentResponse],
    status_code=status.HTTP_201_CREATED,
    responses=error_responses(
        {
            403: ["EXAM_MANAGE_FORBIDDEN"],
            404: ["EXAM_NOT_FOUND"],
            409: ["EXAM_ARCHIVED", "ASSIGNMENT_CONFLICT"],
            422: ["UNKNOWN_STUDENTS", "UNKNOWN_GROUPS", "ACCOMMODATIONS_INVALID"],
        }
    ),
)
async def assign_exam(
    exam_id: str,
    payload: ExamAssignmentRequest,
    request: Request,
    response: Response,
    principal: Principal = Depends(require_permission("exams.manage")),
    db: AsyncSession = Depends(get_db),
) -> list[ExamAssignmentResponse]:
    """Создаёт назначения; уже назначенные студенты пропускаются (их число — в заголовке
    ``X-Skipped-Count``), их приспособления меняются через PATCH."""
    organization_id, actor_id = principal.organization_id, principal.user.id
    directory_ids = []
    if payload.directory:
        ensure_assignable(await authorize_exam(db, principal, exam_id, manage=True))
        directory_ids, _ = await resolve_students(db, principal, request, payload.directory)
    exam = await authorize_exam(db, principal, exam_id, lock=True, manage=True)
    ensure_assignable(exam)
    accommodations = validated_accommodations(payload.accommodations)
    requested = set(payload.student_ids).union(directory_ids)
    explicit = await students_with_role(db, organization_id, requested)
    if explicit != requested:
        raise api_error(
            422,
            "UNKNOWN_STUDENTS",
            "Some users are not students of this organization",
            student_ids=sorted(requested - explicit),
        )
    student_ids = explicit | await group_students(db, organization_id, set(payload.group_ids))
    # Связь с группами сохраняется: студенты, добавленные в группу позже, получат экзамен сами.
    await link_exam_groups(
        db,
        organization_id=organization_id,
        exam_id=exam_id,
        group_ids=payload.group_ids,
        actor_id=actor_id,
        extra_time_minutes=payload.extra_time_minutes,
        accommodations=accommodations,
    )
    existing = (
        set(
            await db.scalars(
                select(ExamAssignment.student_id).where(
                    ExamAssignment.exam_id == exam_id,
                    ExamAssignment.student_id.in_(student_ids),
                )
            )
        )
        if student_ids
        else set()
    )
    assignments = [
        ExamAssignment(
            organization_id=organization_id,
            exam_id=exam_id,
            student_id=student_id,
            assigned_by=actor_id,
            extra_time_minutes=payload.extra_time_minutes,
            accommodations_json=accommodations,
        )
        for student_id in sorted(student_ids - existing)
    ]
    db.add_all(assignments)
    try:
        await db.flush()
    except IntegrityError as exc:
        # Параллельное назначение того же студента — конфликт, а не 500.
        await db.rollback()
        raise api_error(409, "ASSIGNMENT_CONFLICT", "Assignment already exists") from exc
    created_ids = [assignment.student_id for assignment in assignments]
    add_audit_log(
        db,
        request=request,
        action="exam.assigned",
        object_type="exam",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=exam_id,
        new_values={
            "count": len(created_ids),
            "student_ids": created_ids[:AUDIT_ID_LIMIT],
            "group_ids": sorted(payload.group_ids),
            "extra_time_minutes": payload.extra_time_minutes,
            "accommodations": accommodations,
        },
    )
    await db.commit()
    response.headers["X-Skipped-Count"] = str(len(existing))
    return [
        ExamAssignmentResponse(
            id=assignment.id,
            exam_id=assignment.exam_id,
            student_id=assignment.student_id,
            assigned_at=assignment.assigned_at,
            extra_time_minutes=assignment.extra_time_minutes,
            accommodations=assignment.accommodations_json,
        )
        for assignment in assignments
    ]


@router.patch(
    "/exams/{exam_id}/assignments/{assignment_id}",
    response_model=ExamAssignmentRow,
    responses=error_responses(
        {
            403: ["EXAM_MANAGE_FORBIDDEN"],
            404: ["EXAM_NOT_FOUND", "ASSIGNMENT_NOT_FOUND"],
            409: ["EXAM_ARCHIVED", "ASSIGNMENT_HAS_SESSIONS"],
            422: ["ACCOMMODATIONS_INVALID"],
        }
    ),
)
async def update_assignment(
    exam_id: str,
    assignment_id: str,
    payload: ExamAssignmentUpdateRequest,
    request: Request,
    principal: Principal = Depends(require_permission("exams.manage")),
    db: AsyncSession = Depends(get_db),
) -> ExamAssignmentRow:
    organization_id, actor_id = principal.organization_id, principal.user.id
    assignment = await editable_assignment(db, principal, exam_id, assignment_id)
    old = {
        "extra_time_minutes": assignment.extra_time_minutes,
        "accommodations": assignment.accommodations_json,
    }
    if payload.extra_time_minutes is not None:
        assignment.extra_time_minutes = payload.extra_time_minutes
    if "accommodations" in payload.model_fields_set:
        assignment.accommodations_json = validated_accommodations(payload.accommodations)
    add_audit_log(
        db,
        request=request,
        action="exam.assignment_updated",
        object_type="exam_assignment",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=assignment_id,
        old_values=old,
        new_values={
            "extra_time_minutes": assignment.extra_time_minutes,
            "accommodations": assignment.accommodations_json,
        },
    )
    await db.commit()
    student = await db.get(User, assignment.student_id)
    return (
        await build_rows(
            db,
            [(assignment, student.full_name if student else "", student.email if student else "")],
        )
    )[0]


@router.delete(
    "/exams/{exam_id}/assignments/{assignment_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    responses=error_responses(
        {
            403: ["EXAM_MANAGE_FORBIDDEN"],
            404: ["EXAM_NOT_FOUND", "ASSIGNMENT_NOT_FOUND"],
            409: ["EXAM_ARCHIVED", "ASSIGNMENT_HAS_SESSIONS"],
        }
    ),
)
async def delete_assignment(
    exam_id: str,
    assignment_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("exams.manage")),
    db: AsyncSession = Depends(get_db),
) -> Response:
    organization_id, actor_id = principal.organization_id, principal.user.id
    assignment = await editable_assignment(db, principal, exam_id, assignment_id)
    student_id = assignment.student_id
    await db.delete(assignment)
    add_audit_log(
        db,
        request=request,
        action="exam.assignment_deleted",
        object_type="exam",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=exam_id,
        old_values={"assignment_id": assignment_id, "student_id": student_id},
    )
    await db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)

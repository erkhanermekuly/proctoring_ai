"""Сотрудники экзамена: список, добавление/смена роли, удаление (с аудитом).

TEACHER-сотрудник управляет экзаменом вместе с владельцем, PROCTOR — только наблюдает.
Изменять состав могут только управляющие экзаменом (authz, ``manage=True``).
"""

from fastapi import APIRouter, Depends, Request, Response, status
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.audit import add_audit_log
from app.authz import OVERSEE_PERMISSION, authorize_exam
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.models import ExamStaff, ExamStaffRole, Role, User
from app.schemas import ExamStaffRequest, ExamStaffResponse
from app.schemas_exams import error_responses

router = APIRouter(tags=["exams"])

# Какие права нужны пользователю для роли сотрудника экзамена.
STAFF_ROLE_PERMISSIONS = {
    ExamStaffRole.TEACHER: {"exams.manage", "exams.grade"},
    ExamStaffRole.PROCTOR: {"proctoring.review"},
}


async def staff_rows(db: AsyncSession, exam_id: str) -> list[ExamStaffResponse]:
    rows = (
        await db.execute(
            select(ExamStaff, User.full_name, User.email)
            .join(User, User.id == ExamStaff.user_id)
            .where(ExamStaff.exam_id == exam_id)
            .order_by(User.full_name, User.id)
        )
    ).all()
    return [
        ExamStaffResponse.model_validate(member).model_copy(
            update={"full_name": full_name, "email": email}
        )
        for member, full_name, email in rows
    ]


@router.get(
    "/exams/{exam_id}/staff",
    response_model=list[ExamStaffResponse],
    responses=error_responses({404: ["EXAM_NOT_FOUND"]}),
)
async def list_exam_staff(
    exam_id: str,
    principal: Principal = Depends(require_permission("exams.manage", OVERSEE_PERMISSION)),
    db: AsyncSession = Depends(get_db),
) -> list[ExamStaffResponse]:
    exam = await authorize_exam(db, principal, exam_id)
    return await staff_rows(db, exam.id)


@router.post(
    "/exams/{exam_id}/staff",
    response_model=list[ExamStaffResponse],
    status_code=status.HTTP_201_CREATED,
    responses=error_responses(
        {
            403: ["EXAM_MANAGE_FORBIDDEN"],
            404: ["EXAM_NOT_FOUND"],
            409: ["STAFF_CONFLICT"],
            422: ["STAFF_ROLE_MISMATCH"],
        }
    ),
)
async def add_exam_staff(
    exam_id: str,
    payload: ExamStaffRequest,
    request: Request,
    principal: Principal = Depends(require_permission("exams.manage")),
    db: AsyncSession = Depends(get_db),
) -> list[ExamStaffResponse]:
    """Добавляет сотрудников или меняет роль уже добавленных; ответ — текущий состав."""
    organization_id, actor_id = principal.organization_id, principal.user.id
    exam = await authorize_exam(db, principal, exam_id, lock=True, manage=True)
    user_ids = set(payload.user_ids)
    users = list(
        await db.scalars(
            select(User)
            .options(selectinload(User.roles).selectinload(Role.permissions))
            .where(User.id.in_(user_ids), User.organization_id == organization_id)
        )
    )
    required = STAFF_ROLE_PERMISSIONS[ExamStaffRole(payload.role)]
    capable = {
        user.id
        for user in users
        if any(
            permission.code in required for role in user.roles for permission in role.permissions
        )
    }
    if capable != user_ids:
        raise api_error(
            422,
            "STAFF_ROLE_MISMATCH",
            "Every staff member must have permissions for this exam role",
            user_ids=sorted(user_ids - capable),
            role=payload.role,
        )
    existing = {
        member.user_id: member
        for member in await db.scalars(
            select(ExamStaff).where(ExamStaff.exam_id == exam.id, ExamStaff.user_id.in_(user_ids))
        )
    }
    added = sorted(user_ids - set(existing))
    changed = sorted(uid for uid, member in existing.items() if member.role != payload.role)
    for user_id in changed:
        existing[user_id].role = payload.role
    db.add_all(
        ExamStaff(exam_id=exam_id, user_id=user_id, role=payload.role, assigned_by=actor_id)
        for user_id in added
    )
    try:
        await db.flush()
    except IntegrityError as exc:
        await db.rollback()
        raise api_error(409, "STAFF_CONFLICT", "Staff member was added concurrently") from exc
    if added or changed:
        add_audit_log(
            db,
            request=request,
            action="exam.staff_added",
            object_type="exam",
            organization_id=organization_id,
            actor_id=actor_id,
            object_id=exam_id,
            new_values={"user_ids": added, "role_changed": changed, "role": payload.role},
        )
    await db.commit()
    return await staff_rows(db, exam_id)


@router.delete(
    "/exams/{exam_id}/staff/{user_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    responses=error_responses(
        {403: ["EXAM_MANAGE_FORBIDDEN"], 404: ["EXAM_NOT_FOUND", "STAFF_NOT_FOUND"]}
    ),
)
async def remove_exam_staff(
    exam_id: str,
    user_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("exams.manage")),
    db: AsyncSession = Depends(get_db),
) -> Response:
    organization_id, actor_id = principal.organization_id, principal.user.id
    await authorize_exam(db, principal, exam_id, lock=True, manage=True)
    member = await db.scalar(
        select(ExamStaff).where(ExamStaff.exam_id == exam_id, ExamStaff.user_id == user_id)
    )
    if member is None:
        raise api_error(404, "STAFF_NOT_FOUND", "Staff member not found")
    old_role = member.role
    await db.delete(member)
    add_audit_log(
        db,
        request=request,
        action="exam.staff_removed",
        object_type="exam",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=exam_id,
        old_values={"user_id": user_id, "role": old_role},
    )
    await db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)

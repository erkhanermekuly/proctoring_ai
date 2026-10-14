"""POST /admin/groups/{id}/import — импорт студентов из CSV в одну группу.

Доступно владельцу группы (``groups.manage.own``, преподаватель) и администратору
(``groups.manage``). Формат — как у общего импорта (``app.user_import``), но:

- все строки — студенты: строка с другой ролью — ошибка ``ROLE_FORBIDDEN``;
- столбец ``group`` не используется: все попадают в выбранную группу;
- существующий студент только добавляется в группу (его учётная запись не меняется),
  существующий пользователь с другой ролью — ошибка ``USER_NOT_STUDENT``.
"""

import uuid

from fastapi import APIRouter, Depends, Query, Request, status
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.exam_group_assignments import assign_group_exams
from app.groups_api import ALL_GROUPS, OWN_GROUPS, STUDENT_ROLE, load_managed_group
from app.models import Role, User, UserGroup, UserRole
from app.schemas_accounts import (
    UserImportCredential,
    UserImportError,
    UserImportResponse,
    UserImportStudent,
)
from app.security import generate_temporary_password, temporary_password_deadline
from app.user_import import ImportRow, existing_by_email, hash_all, parse_users_csv
from app.user_import_api import read_limited_body

router = APIRouter(prefix="/admin", tags=["groups"])


async def student_ids(db: AsyncSession, user_ids: list[str]) -> set[str]:
    if not user_ids:
        return set()
    return set(
        await db.scalars(
            select(UserRole.user_id)
            .join(Role, Role.id == UserRole.role_id)
            .where(UserRole.user_id.in_(user_ids), Role.code == STUDENT_ROLE)
        )
    )


@router.post("/groups/{group_id}/import", response_model=UserImportResponse)
async def import_group_students(
    group_id: str,
    request: Request,
    dry_run: bool = Query(default=False),
    principal: Principal = Depends(require_permission(ALL_GROUPS, OWN_GROUPS)),
    db: AsyncSession = Depends(get_db),
) -> UserImportResponse:
    actor_id, organization_id = principal.user.id, principal.organization_id
    await load_managed_group(db, principal, group_id)
    # Соединение с БД возвращается в пул до чтения тела.
    await db.commit()
    parsed = parse_users_csv(await read_limited_body(request))
    errors = list(parsed.errors)
    role = await db.scalar(
        select(Role).where(Role.organization_id == organization_id, Role.code == STUDENT_ROLE)
    )
    if role is None:  # pragma: no cover - роли создаёт bootstrap
        raise api_error(status.HTTP_409_CONFLICT, "ROLE_UNKNOWN", "Student role is missing")
    existing = await existing_by_email(db, organization_id, [row.email for row in parsed.rows])
    students = await student_ids(db, list(existing.values()))
    members = set(await db.scalars(select(UserGroup.user_id).where(UserGroup.group_id == group_id)))
    to_create: list[ImportRow] = []
    to_join: list[str] = []
    skipped = 0
    for row in parsed.rows:
        if row.role != STUDENT_ROLE:
            errors.append(
                UserImportError(
                    line=row.line, code="ROLE_FORBIDDEN", message=row.role, email=row.email
                )
            )
        elif row.email in existing:
            user_id = existing[row.email]
            if user_id not in students:
                errors.append(
                    UserImportError(
                        line=row.line,
                        code="USER_NOT_STUDENT",
                        message="The user exists and is not a student",
                        email=row.email,
                    )
                )
                continue
            skipped += 1
            if user_id not in members:
                to_join.append(user_id)
        else:
            to_create.append(row)
    to_join = list(dict.fromkeys(to_join))
    memberships = len(to_join) + len(to_create)
    await db.commit()
    if dry_run:
        return UserImportResponse(
            dry_run=True,
            created=len(to_create),
            skipped=skipped,
            groups_created=0,
            memberships_added=memberships,
            errors=sorted(errors, key=lambda item: item.line),
            credentials=[],
        )
    generated = {row.email: generate_temporary_password() for row in to_create if not row.password}
    expires_at = temporary_password_deadline()
    hashes = await hash_all(
        [(row.password or generated[row.email], row.password is None) for row in to_create]
    )
    try:
        # Группа могла быть удалена или передана, пока хешировались пароли.
        await load_managed_group(db, principal, group_id)
        students: list[UserImportStudent] = []
        if to_join:
            joined = await db.execute(
                select(User.id, User.email, User.full_name).where(User.id.in_(to_join))
            )
            students = [
                UserImportStudent(user_id=user_id, email=email, full_name=name, status="ADDED")
                for user_id, email, name in joined
            ]
        created_ids: list[str] = []
        for row, encoded in zip(to_create, hashes, strict=True):
            user_id = str(uuid.uuid4())
            students.append(
                UserImportStudent(
                    user_id=user_id,
                    email=row.email,
                    full_name=row.full_name,
                    status="CREATED",
                    temporary_password=generated.get(row.email),
                )
            )
            db.add(
                User(
                    id=user_id,
                    organization_id=organization_id,
                    email=row.email,
                    full_name=row.full_name,
                    password_hash=encoded,
                    roles=[role],
                    must_change_password=True,
                    temporary_password_expires_at=expires_at,
                )
            )
            created_ids.append(user_id)
            add_audit_log(
                db,
                request=request,
                action="user.created",
                object_type="user",
                organization_id=organization_id,
                actor_id=actor_id,
                object_id=user_id,
                new_values={
                    "email": row.email,
                    "roles": [STUDENT_ROLE],
                    "groups": [group_id],
                    "source": "group_csv_import",
                },
            )
        await db.flush()
        for user_id in [*to_join, *created_ids]:
            db.add(UserGroup(user_id=user_id, group_id=group_id))
        await assign_group_exams(
            db, organization_id, [(user_id, group_id) for user_id in [*to_join, *created_ids]]
        )
        add_audit_log(
            db,
            request=request,
            action="group.students_imported",
            object_type="group",
            organization_id=organization_id,
            actor_id=actor_id,
            object_id=group_id,
            new_values={
                "created": len(created_ids),
                "skipped": skipped,
                "errors": len(errors),
                "memberships_added": memberships,
            },
        )
        await db.commit()
    except IntegrityError as exc:
        await db.rollback()
        raise api_error(
            status.HTTP_409_CONFLICT,
            "IMPORT_CONFLICT",
            "Users or the group were changed concurrently; run the import again",
        ) from exc
    return UserImportResponse(
        dry_run=False,
        created=len(to_create),
        skipped=skipped,
        groups_created=0,
        memberships_added=memberships,
        errors=sorted(errors, key=lambda item: item.line),
        credentials=[
            UserImportCredential(
                email=row.email, full_name=row.full_name, temporary_password=generated[row.email]
            )
            for row in to_create
            if row.email in generated
        ],
        # Сначала новые (с паролями), затем добавленные; внутри — по ФИО.
        students=sorted(students, key=lambda item: (item.status != "CREATED", item.full_name)),
        temporary_password_expires_at=expires_at if to_create else None,
    )

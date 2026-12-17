"""POST /admin/users/import — импорт пользователей из CSV (подключается к роутеру групп).

Тело читается до открытия транзакции (медленный клиент не держит соединение с БД), пароли
хешируются вне транзакции, запись — одной короткой транзакцией.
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
from app.models import Group, Role, User, UserGroup
from app.schemas_accounts import (
    UserImportCredential,
    UserImportError,
    UserImportResponse,
    UserImportStudent,
)
from app.security import generate_temporary_password, temporary_password_deadline
from app.user_import import (
    MAX_IMPORT_BYTES,
    ImportRow,
    existing_by_email,
    hash_all,
    parse_users_csv,
)

router = APIRouter()
CSV_MEDIA_TYPES = {"text/csv", "application/csv", "text/plain", "application/vnd.ms-excel"}


async def read_limited_body(request: Request) -> bytes:
    media_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    if media_type not in CSV_MEDIA_TYPES:
        raise api_error(
            status.HTTP_415_UNSUPPORTED_MEDIA_TYPE, "IMPORT_MEDIA_TYPE", "Send text/csv"
        )
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > MAX_IMPORT_BYTES:
        raise api_error(
            413, "IMPORT_TOO_LARGE", "The file is too large", max_bytes=MAX_IMPORT_BYTES
        )
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > MAX_IMPORT_BYTES:
            raise api_error(
                413, "IMPORT_TOO_LARGE", "The file is too large", max_bytes=MAX_IMPORT_BYTES
            )
    return bytes(body)


def importer_permissions(principal: Principal) -> Principal:
    if "users.create" not in principal.permissions:
        raise api_error(status.HTTP_403_FORBIDDEN, "FORBIDDEN", "users.create is required")
    return principal


@router.post("/users/import", response_model=UserImportResponse)
async def import_users(
    request: Request,
    dry_run: bool = Query(default=False),
    principal: Principal = Depends(require_permission("groups.manage")),
    db: AsyncSession = Depends(get_db),
) -> UserImportResponse:
    importer_permissions(principal)
    actor_id, organization_id = principal.user.id, principal.organization_id
    # Соединение с БД возвращается в пул до чтения тела (commit не «протухает» principal).
    await db.commit()
    parsed = parse_users_csv(await read_limited_body(request))
    errors = list(parsed.errors)
    roles = {
        role.code: role
        for role in await db.scalars(select(Role).where(Role.organization_id == organization_id))
    }
    existing = await existing_by_email(db, organization_id, [row.email for row in parsed.rows])
    groups = {
        group.name.lower(): group
        for group in await db.scalars(select(Group).where(Group.organization_id == organization_id))
    }
    to_create: list[ImportRow] = []
    to_join: list[tuple[str, str]] = []  # (user_id, group name) для существующих
    for row in parsed.rows:
        if row.role not in roles:
            errors.append(
                UserImportError(
                    line=row.line, code="ROLE_UNKNOWN", message=row.role, email=row.email
                )
            )
        elif row.email in existing:
            if row.group:
                to_join.append((existing[row.email], row.group))
        else:
            to_create.append(row)
    # Группы сравниваются без учёта регистра (как уникальный ключ в MySQL).
    new_groups: dict[str, str] = {}
    for name in [row.group for row in to_create if row.group] + [name for _, name in to_join]:
        if name.lower() not in groups and name.lower() not in new_groups:
            new_groups[name.lower()] = name
    new_group_names = list(new_groups.values())
    existing_members: set[tuple[str, str]] = set()
    join_group_ids = {groups[name.lower()].id for _, name in to_join if name.lower() in groups}
    if join_group_ids:
        rows = await db.execute(
            select(UserGroup.user_id, UserGroup.group_id).where(
                UserGroup.group_id.in_(join_group_ids)
            )
        )
        existing_members = {(user_id, group_id) for user_id, group_id in rows}
    pending_joins = [
        (user_id, name)
        for user_id, name in to_join
        if name.lower() not in groups or (user_id, groups[name.lower()].id) not in existing_members
    ]
    memberships = len(pending_joins) + sum(1 for row in to_create if row.group)
    skipped = sum(1 for row in parsed.rows if row.role in roles and row.email in existing)
    if dry_run:
        await db.commit()
        return UserImportResponse(
            dry_run=True,
            created=len(to_create),
            skipped=skipped,
            groups_created=len(new_group_names),
            memberships_added=memberships,
            errors=sorted(errors, key=lambda item: item.line),
            credentials=[],
        )
    await db.commit()  # хеширование — без открытой транзакции
    generated = {row.email: generate_temporary_password() for row in to_create if not row.password}
    expires_at = temporary_password_deadline()
    hashes = await hash_all(
        [(row.password or generated[row.email], row.password is None) for row in to_create]
    )
    try:
        for name in new_group_names:
            group = Group(organization_id=organization_id, name=name)
            db.add(group)
            groups[name.lower()] = group
        await db.flush()
        created_ids: list[str] = []
        students: list[UserImportStudent] = []
        for row, encoded in zip(to_create, hashes, strict=True):
            # id задаётся заранее: членство и аудит без flush на каждую строку.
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
                    roles=[roles[row.role]],
                    must_change_password=True,
                    temporary_password_expires_at=expires_at,
                )
            )
            created_ids.append(user_id)
            if row.group:
                pending_joins.append((user_id, row.group))
            add_audit_log(
                db,
                request=request,
                action="user.created",
                object_type="user",
                organization_id=organization_id,
                actor_id=actor_id,
                object_id=user_id,
                new_values={"email": row.email, "roles": [row.role], "source": "csv_import"},
            )
        # Членство — после вставки пользователей (внешние ключи MySQL проверяются сразу).
        await db.flush()
        for user_id, name in pending_joins:
            db.add(UserGroup(user_id=user_id, group_id=groups[name.lower()].id))
        await assign_group_exams(
            db,
            organization_id,
            [(user_id, groups[name.lower()].id) for user_id, name in pending_joins],
        )
        add_audit_log(
            db,
            request=request,
            action="users.imported",
            object_type="organization",
            organization_id=organization_id,
            actor_id=actor_id,
            object_id=organization_id,
            new_values={
                "created": len(created_ids),
                "skipped": skipped,
                "errors": len(errors),
                "groups_created": new_group_names[:100],
                "memberships_added": memberships,
            },
        )
        await db.commit()
    except IntegrityError as exc:
        await db.rollback()
        raise api_error(
            status.HTTP_409_CONFLICT,
            "IMPORT_CONFLICT",
            "Users or groups were changed concurrently; run the import again",
        ) from exc
    return UserImportResponse(
        dry_run=False,
        created=len(to_create),
        skipped=skipped,
        groups_created=len(new_group_names),
        memberships_added=memberships,
        errors=sorted(errors, key=lambda item: item.line),
        credentials=[
            UserImportCredential(
                email=row.email, full_name=row.full_name, temporary_password=generated[row.email]
            )
            for row in to_create
            if row.email in generated
        ],
        students=sorted(students, key=lambda item: item.full_name),
        temporary_password_expires_at=expires_at if to_create else None,
    )

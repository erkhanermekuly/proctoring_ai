"""Группы пользователей и импорт из CSV. Владелец — домен «учётные записи».

Чтение — ``users.read`` (выбор группы при назначении экзамена), изменения — ``groups.manage``
(все группы организации) или ``groups.manage.own`` (преподаватель: только группы, которые он
создал; в них — только студенты). Чужую группу преподаватель видит, но изменить не может
(403 ``GROUP_MANAGE_FORBIDDEN``); роли и учётные записи студентов он не меняет.
Для назначения экзамена группе домен экзаменов использует ``group_member_ids``.
"""

from fastapi import APIRouter, Depends, Query, Request, Response, status
from sqlalchemy import delete, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.accounts import end_all_sessions, groups_by_user, user_response
from app.ad_auth import LINKED_ACTION
from app.admin_api import filtered_users, like_pattern
from app.audit import add_audit_log
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.exam_group_assignments import assign_group_exams
from app.models import (
    AuditLog,
    ExamGroupAssignment,
    Group,
    Role,
    User,
    UserGroup,
    UserRole,
    UserStatus,
)
from app.password_policy import ensure_password_policy
from app.schemas import UserListResponse
from app.schemas_accounts import (
    GroupCreateRequest,
    GroupListResponse,
    GroupMembersRequest,
    GroupMembersResult,
    GroupResponse,
    GroupStudentCreateRequest,
    GroupStudentCreateResponse,
    GroupUpdateRequest,
    TemporaryPasswordResponse,
    UserImportResponse,
)
from app.security import (
    generate_temporary_password,
    hash_password_async,
    hash_temporary_password_async,
    temporary_password_deadline,
)
from app.student_release import release_orphan_student
from app.user_import_api import router as import_router

router = APIRouter(prefix="/admin", tags=["groups"])
ALL_GROUPS = "groups.manage"
OWN_GROUPS = "groups.manage.own"
STUDENT_ROLE = "STUDENT"


def manages_all_groups(principal: Principal) -> bool:
    return ALL_GROUPS in principal.permissions


def may_manage(principal: Principal, group: Group) -> bool:
    return manages_all_groups(principal) or (
        OWN_GROUPS in principal.permissions and group.owner_id == principal.user.id
    )


async def group_member_ids(
    db: AsyncSession, organization_id: str, group_ids: list[str]
) -> list[str]:
    """Участники групп организации (для назначения экзамена группам)."""
    if not group_ids:
        return []
    rows = await db.scalars(
        select(UserGroup.user_id)
        .join(Group, Group.id == UserGroup.group_id)
        .where(Group.organization_id == organization_id, Group.id.in_(group_ids))
        .distinct()
    )
    return list(rows)


async def member_count(db: AsyncSession, group_id: str) -> int:
    count = await db.scalar(
        select(func.count()).select_from(UserGroup).where(UserGroup.group_id == group_id)
    )
    return int(count or 0)


def group_response(group: Group, members: int, principal: Principal) -> GroupResponse:
    response = GroupResponse.model_validate(group)
    response.member_count = members
    response.can_manage = may_manage(principal, group)
    return response


async def load_group(db: AsyncSession, organization_id: str, group_id: str) -> Group:
    group = await db.scalar(
        select(Group).where(Group.id == group_id, Group.organization_id == organization_id)
    )
    if group is None:
        raise api_error(status.HTTP_404_NOT_FOUND, "GROUP_NOT_FOUND", "Group not found")
    return group


async def load_managed_group(db: AsyncSession, principal: Principal, group_id: str) -> Group:
    """Группа, которую principal может изменять: любая (groups.manage) или своя."""
    group = await load_group(db, principal.organization_id, group_id)
    if not may_manage(principal, group):
        raise api_error(
            status.HTTP_403_FORBIDDEN,
            "GROUP_MANAGE_FORBIDDEN",
            "Only the group owner or an administrator may change this group",
        )
    return group


async def ensure_students(db: AsyncSession, organization_id: str, user_ids: list[str]) -> None:
    """Преподаватель добавляет в свою группу только активных студентов."""
    students = set(
        await db.scalars(
            select(User.id)
            .join(UserRole, UserRole.user_id == User.id)
            .join(Role, Role.id == UserRole.role_id)
            .where(
                User.organization_id == organization_id,
                User.id.in_(user_ids),
                User.status == UserStatus.ACTIVE,
                Role.code == STUDENT_ROLE,
            )
        )
    )
    others = [user_id for user_id in user_ids if user_id not in students]
    if others:
        raise api_error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "USER_NOT_STUDENT",
            "Only active students can be added to your group",
            user_ids=others[:50],
        )


async def created_by_caller(db: AsyncSession, principal: Principal, user_id: str) -> bool:
    """Учётную запись создал этот пользователь (последняя запись аудита ``user.created``;
    журнал аудита неизменяем — триггеры БД запрещают UPDATE/DELETE)."""
    actor = await db.scalar(
        select(AuditLog.actor_id)
        .where(
            AuditLog.organization_id == principal.organization_id,
            AuditLog.object_type == "user",
            AuditLog.object_id == user_id,
            AuditLog.action == "user.created",
        )
        .order_by(AuditLog.created_at.desc())
        .limit(1)
    )
    return actor is not None and actor == principal.user.id


async def linked_to_directory(db: AsyncSession, principal: Principal, user_id: str) -> bool:
    """Студент хотя бы раз вошёл паролем Active Directory (app.auth_api.link_to_directory)."""
    linked = await db.scalar(
        select(AuditLog.id)
        .where(
            AuditLog.organization_id == principal.organization_id,
            AuditLog.object_type == "user",
            AuditLog.object_id == user_id,
            AuditLog.action == LINKED_ACTION,
        )
        .limit(1)
    )
    return linked is not None


async def may_take_over_account(db: AsyncSession, principal: Principal, user_id: str) -> bool:
    """Новый пароль, удаление или архивирование учётной записи студента.

    Администратор (groups.manage) — любого студента. Преподаватель (groups.manage.own) —
    только созданного им самим: студента может добавить в свою группу любой преподаватель, и
    без этой проверки он выдал бы себе пароль чужого студента (студента администратора, из
    Platonus или LMS) и вошёл под ним. Созданного им студента, который уже входил через AD
    университета, — тоже нет: паролем владеет каталог, а локальный пароль от преподавателя
    позволил бы войти под студентом (например, сдать за него экзамен)."""
    if manages_all_groups(principal):
        return True
    return await created_by_caller(db, principal, user_id) and not await linked_to_directory(
        db, principal, user_id
    )


async def release_student(
    db: AsyncSession, request: Request, principal: Principal, user_id: str, group_id: str
) -> bool:
    """Освобождает e-mail студента без групп (см. app.student_release) и пишет аудит."""
    if not await may_take_over_account(db, principal, user_id):
        return False
    released = await release_orphan_student(db, principal.organization_id, user_id)
    if released is None:
        return False
    add_audit_log(
        db,
        request=request,
        action="user.deleted" if released == "deleted" else "user.archived",
        object_type="user",
        organization_id=principal.organization_id,
        actor_id=principal.user.id,
        object_id=user_id,
        new_values={"reason": "removed_from_groups", "group_id": group_id},
    )
    return True


def group_exists() -> Exception:
    return api_error(status.HTTP_409_CONFLICT, "GROUP_EXISTS", "A group with this name exists")


@router.get("/groups", response_model=GroupListResponse)
async def list_groups(
    q: str | None = Query(default=None, max_length=100),
    mine: bool = Query(default=False, description="Только группы, созданные текущим пользователем"),
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    principal: Principal = Depends(require_permission("users.read")),
    db: AsyncSession = Depends(get_db),
) -> GroupListResponse:
    statement = select(Group).where(Group.organization_id == principal.organization_id)
    if mine:
        statement = statement.where(Group.owner_id == principal.user.id)
    if q:
        pattern = like_pattern(q)
        statement = statement.where(
            or_(
                func.lower(Group.name).like(pattern, escape="\\"),
                func.lower(func.coalesce(Group.code, "")).like(pattern, escape="\\"),
            )
        )
    total = await db.scalar(select(func.count()).select_from(statement.subquery()))
    groups = list(
        await db.scalars(statement.order_by(Group.name, Group.id).limit(limit).offset(offset))
    )
    counts = dict(
        (
            await db.execute(
                select(UserGroup.group_id, func.count())
                .where(UserGroup.group_id.in_([group.id for group in groups]))
                .group_by(UserGroup.group_id)
            )
        ).all()
    )
    return GroupListResponse(
        items=[group_response(group, int(counts.get(group.id, 0)), principal) for group in groups],
        total=int(total or 0),
        limit=limit,
        offset=offset,
    )


@router.post("/groups", response_model=GroupResponse, status_code=status.HTTP_201_CREATED)
async def create_group(
    payload: GroupCreateRequest,
    request: Request,
    principal: Principal = Depends(require_permission(ALL_GROUPS, OWN_GROUPS)),
    db: AsyncSession = Depends(get_db),
) -> GroupResponse:
    actor_id, organization_id = principal.user.id, principal.organization_id
    group = Group(
        organization_id=organization_id,
        name=" ".join(payload.name.split()),
        code=(payload.code or "").strip() or None,
        # Группа администрации — без владельца; группа преподавателя — его собственная.
        owner_id=None if manages_all_groups(principal) else actor_id,
    )
    db.add(group)
    try:
        await db.flush()
    except IntegrityError as exc:
        await db.rollback()
        raise group_exists() from exc
    add_audit_log(
        db,
        request=request,
        action="group.created",
        object_type="group",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=group.id,
        new_values={"name": group.name, "code": group.code, "owner_id": group.owner_id},
    )
    await db.commit()
    return group_response(group, 0, principal)


@router.patch("/groups/{group_id}", response_model=GroupResponse)
async def update_group(
    group_id: str,
    payload: GroupUpdateRequest,
    request: Request,
    principal: Principal = Depends(require_permission(ALL_GROUPS, OWN_GROUPS)),
    db: AsyncSession = Depends(get_db),
) -> GroupResponse:
    actor_id, organization_id = principal.user.id, principal.organization_id
    group = await load_managed_group(db, principal, group_id)
    old_values = {"name": group.name, "code": group.code}
    if payload.name is not None:
        group.name = " ".join(payload.name.split())
    if payload.code is not None:
        group.code = payload.code.strip() or None
    new_values = {"name": group.name, "code": group.code}
    try:
        await db.flush()
    except IntegrityError as exc:
        await db.rollback()
        raise group_exists() from exc
    add_audit_log(
        db,
        request=request,
        action="group.updated",
        object_type="group",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=group_id,
        old_values=old_values,
        new_values=new_values,
    )
    await db.commit()
    return group_response(group, await member_count(db, group_id), principal)


@router.delete("/groups/{group_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_group(
    group_id: str,
    request: Request,
    principal: Principal = Depends(require_permission(ALL_GROUPS, OWN_GROUPS)),
    db: AsyncSession = Depends(get_db),
) -> Response:
    """Удаляет группу, членство и постоянные назначения экзаменов группе; назначения
    экзаменов студентам (exam_assignments) не затрагиваются."""
    actor_id, organization_id = principal.user.id, principal.organization_id
    group = await load_managed_group(db, principal, group_id)
    members = await member_count(db, group_id)
    old_values = {"name": group.name, "code": group.code, "member_count": members}
    await db.execute(delete(UserGroup).where(UserGroup.group_id == group_id))
    await db.execute(delete(ExamGroupAssignment).where(ExamGroupAssignment.group_id == group_id))
    await db.delete(group)
    add_audit_log(
        db,
        request=request,
        action="group.deleted",
        object_type="group",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=group_id,
        old_values=old_values,
    )
    await db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/groups/{group_id}/members", response_model=UserListResponse)
async def list_members(
    group_id: str,
    q: str | None = Query(default=None, max_length=100),
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    principal: Principal = Depends(require_permission("users.read")),
    db: AsyncSession = Depends(get_db),
) -> UserListResponse:
    group = await load_group(db, principal.organization_id, group_id)
    detailed = "users.manage" in principal.permissions
    statement = filtered_users(
        principal.organization_id,
        role=None,
        q=q,
        group_id=group_id,
        user_status=None,
        detailed=detailed,
    )
    total = await db.scalar(select(func.count()).select_from(statement.subquery()))
    users = list(
        await db.scalars(
            statement.options(selectinload(User.roles))
            .order_by(User.full_name, User.email, User.id)
            .limit(limit)
            .offset(offset)
        )
    )
    groups = await groups_by_user(db, [user.id for user in users]) if detailed else {}
    items = [
        user_response(
            u, groups=groups.get(u.id), detailed=detailed, profile=principal.processing_profile
        )
        for u in users
    ]
    if not detailed and may_manage(principal, group):
        # Владелец группы видит, кто ещё не сменил выданный пароль и не истёк ли он.
        for item, user in zip(items, users, strict=True):
            item.must_change_password = bool(user.must_change_password)
            item.temporary_password_expires_at = user.temporary_password_expires_at
    return UserListResponse(items=items, total=int(total or 0), limit=limit, offset=offset)


async def add_to_group(
    db: AsyncSession,
    request: Request,
    actor_id: str,
    organization_id: str,
    group_id: str,
    requested: list[str],
) -> list[str]:
    """Добавляет существующих пользователей в группу (без commit): кого добавили. Права и роли
    проверяет вызывающий; экзамены группы назначаются новым участникам сразу."""
    added: list[str] = []
    for attempt in range(2):
        present = set(
            await db.scalars(
                select(UserGroup.user_id).where(
                    UserGroup.group_id == group_id, UserGroup.user_id.in_(requested)
                )
            )
        )
        added = [user_id for user_id in requested if user_id not in present]
        for user_id in added:
            db.add(UserGroup(user_id=user_id, group_id=group_id))
        try:
            await db.flush()
            break
        except IntegrityError:
            # Параллельное добавление тех же людей: пересчитываем уже существующее членство.
            await db.rollback()
            if attempt == 1:
                raise api_error(
                    status.HTTP_409_CONFLICT, "MEMBERSHIP_CONFLICT", "Retry the request"
                ) from None
    if added:
        await assign_group_exams(db, organization_id, [(user_id, group_id) for user_id in added])
        add_audit_log(
            db,
            request=request,
            action="group.members_added",
            object_type="group",
            organization_id=organization_id,
            actor_id=actor_id,
            object_id=group_id,
            new_values={"user_ids": added[:200], "count": len(added)},
        )
    return added


@router.post("/groups/{group_id}/members", response_model=GroupMembersResult)
async def add_members(
    group_id: str,
    payload: GroupMembersRequest,
    request: Request,
    principal: Principal = Depends(require_permission(ALL_GROUPS, OWN_GROUPS)),
    db: AsyncSession = Depends(get_db),
) -> GroupMembersResult:
    actor_id, organization_id = principal.user.id, principal.organization_id
    await load_managed_group(db, principal, group_id)
    requested = list(dict.fromkeys(payload.user_ids))
    known = set(
        await db.scalars(
            select(User.id).where(User.organization_id == organization_id, User.id.in_(requested))
        )
    )
    unknown = [user_id for user_id in requested if user_id not in known]
    if unknown:
        raise api_error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "USER_NOT_FOUND",
            "Some users do not exist in the organization",
            user_ids=unknown[:50],
        )
    if not manages_all_groups(principal):
        await ensure_students(db, organization_id, requested)
    added = await add_to_group(db, request, actor_id, organization_id, group_id, requested)
    await db.commit()
    return GroupMembersResult(
        group_id=group_id,
        added=len(added),
        already_members=len(requested) - len(added),
        member_count=await member_count(db, group_id),
    )


@router.post(
    "/groups/{group_id}/students",
    response_model=GroupStudentCreateResponse,
    status_code=status.HTTP_201_CREATED,
)
async def create_student_in_group(
    group_id: str,
    payload: GroupStudentCreateRequest,
    request: Request,
    principal: Principal = Depends(require_permission(ALL_GROUPS, OWN_GROUPS)),
    db: AsyncSession = Depends(get_db),
) -> GroupStudentCreateResponse:
    """Новая учётная запись студента сразу в группе. Роль всегда STUDENT; при первом входе
    студент меняет пароль и снимает эталон лица. Существующий e-mail — 409 USER_EXISTS
    (такого студента добавляют в группу через /members, его учётная запись не меняется);
    исключение — студент без групп, созданный этим же преподавателем (или любой — для
    администратора): его адрес освобождается (app.student_release)."""
    actor_id, organization_id = principal.user.id, principal.organization_id
    await load_managed_group(db, principal, group_id)
    email = str(payload.email).lower()
    if payload.password is not None:
        ensure_password_policy(payload.password, email)
    role = await db.scalar(
        select(Role).where(Role.organization_id == organization_id, Role.code == STUDENT_ROLE)
    )
    if role is None:  # pragma: no cover - роли создаёт bootstrap
        raise api_error(status.HTTP_409_CONFLICT, "ROLE_UNKNOWN", "Student role is missing")
    existing = await db.scalar(
        select(User.id).where(User.organization_id == organization_id, User.email == email)
    )
    # Студент, исключённый из всех групп, освобождает адрес: создаём учётную запись заново.
    if existing is not None and await release_student(db, request, principal, existing, group_id):
        existing = None
    if existing is not None:
        raise api_error(
            status.HTTP_409_CONFLICT, "USER_EXISTS", "User already exists", user_id=existing
        )
    temporary = generate_temporary_password() if payload.password is None else None
    # Хеширование (argon2, ~0,1 с) — без открытой транзакции.
    await db.commit()
    encoded = (
        await hash_temporary_password_async(temporary)
        if temporary is not None
        else await hash_password_async(payload.password or "")
    )
    await load_managed_group(db, principal, group_id)
    user = User(
        organization_id=organization_id,
        email=email,
        full_name=" ".join(payload.full_name.split()),
        password_hash=encoded,
        roles=[role],
        must_change_password=True,
        temporary_password_expires_at=temporary_password_deadline(),
    )
    expires_at = user.temporary_password_expires_at
    db.add(user)
    try:
        await db.flush()
    except IntegrityError as exc:
        await db.rollback()
        raise api_error(status.HTTP_409_CONFLICT, "USER_EXISTS", "User already exists") from exc
    user_id, full_name = user.id, user.full_name
    db.add(UserGroup(user_id=user_id, group_id=group_id))
    await assign_group_exams(db, organization_id, [(user_id, group_id)])
    add_audit_log(
        db,
        request=request,
        action="user.created",
        object_type="user",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=user_id,
        new_values={
            "email": email,
            "roles": [STUDENT_ROLE],
            "groups": [group_id],
            "must_change_password": True,
            "source": "group",
        },
    )
    await db.commit()
    return GroupStudentCreateResponse(
        user_id=user_id,
        email=email,
        full_name=full_name,
        group_id=group_id,
        temporary_password=temporary,
        expires_at=expires_at,
    )


@router.post(
    "/groups/{group_id}/members/{user_id}/password-reset",
    response_model=TemporaryPasswordResponse,
)
async def reset_member_password(
    group_id: str,
    user_id: str,
    request: Request,
    principal: Principal = Depends(require_permission(ALL_GROUPS, OWN_GROUPS)),
    db: AsyncSession = Depends(get_db),
) -> TemporaryPasswordResponse:
    """Новый временный пароль участнику группы (студент потерял или забыл пароль). Только
    активному студенту без других ролей: преподаватель не может так получить доступ к учётной
    записи сотрудника. Пароль показывается один раз, при входе его нужно сменить; все сеансы
    студента завершаются."""
    actor_id, organization_id = principal.user.id, principal.organization_id
    await load_managed_group(db, principal, group_id)
    user = await db.scalar(
        select(User)
        .join(UserGroup, UserGroup.user_id == User.id)
        .where(
            UserGroup.group_id == group_id,
            User.id == user_id,
            User.organization_id == organization_id,
        )
        .options(selectinload(User.roles))
    )
    if user is None:
        raise api_error(status.HTTP_404_NOT_FOUND, "MEMBER_NOT_FOUND", "Not a member of the group")
    if {role.code for role in user.roles} != {STUDENT_ROLE}:
        raise api_error(
            status.HTTP_403_FORBIDDEN,
            "USER_NOT_STUDENT",
            "Only a student's password can be reset from a group",
        )
    if user.status != UserStatus.ACTIVE:
        raise api_error(status.HTTP_409_CONFLICT, "USER_NOT_ACTIVE", "The user is blocked")
    if not await may_take_over_account(db, principal, user_id):
        raise api_error(
            status.HTTP_403_FORBIDDEN,
            "STUDENT_NOT_OWNED",
            "A new password can be issued only to students you created; ask an administrator",
        )
    temporary = generate_temporary_password()
    # Хеширование (облегчённый Argon2id для случайного пароля) — без открытой транзакции.
    await db.commit()
    encoded = await hash_temporary_password_async(temporary)
    await load_managed_group(db, principal, group_id)
    user = await db.scalar(
        select(User).where(User.id == user_id, User.organization_id == organization_id)
    )
    if user is None:  # pragma: no cover - удалён, пока хешировался пароль
        raise api_error(status.HTTP_404_NOT_FOUND, "MEMBER_NOT_FOUND", "Not a member of the group")
    user.password_hash = encoded
    user.must_change_password = True
    user.temporary_password_expires_at = temporary_password_deadline()
    expires_at = user.temporary_password_expires_at
    await end_all_sessions(db, user)
    add_audit_log(
        db,
        request=request,
        action="user.password_reset",
        object_type="user",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=user_id,
        new_values={"must_change_password": True, "group_id": group_id, "source": "group"},
    )
    await db.commit()
    return TemporaryPasswordResponse(
        user_id=user_id, temporary_password=temporary, expires_at=expires_at
    )


@router.delete("/groups/{group_id}/members/{user_id}", status_code=status.HTTP_204_NO_CONTENT)
async def remove_member(
    group_id: str,
    user_id: str,
    request: Request,
    principal: Principal = Depends(require_permission(ALL_GROUPS, OWN_GROUPS)),
    db: AsyncSession = Depends(get_db),
) -> Response:
    actor_id, organization_id = principal.user.id, principal.organization_id
    await load_managed_group(db, principal, group_id)
    result = await db.execute(
        delete(UserGroup).where(UserGroup.group_id == group_id, UserGroup.user_id == user_id)
    )
    if result.rowcount:
        add_audit_log(
            db,
            request=request,
            action="group.member_removed",
            object_type="group",
            organization_id=organization_id,
            actor_id=actor_id,
            object_id=group_id,
            old_values={"user_id": user_id},
        )
        # Исключённый из последней группы студент удаляется, его e-mail снова свободен.
        await release_student(db, request, principal, user_id, group_id)
    await db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


router.include_router(import_router)
__all__ = ["UserImportResponse", "group_member_ids", "router"]

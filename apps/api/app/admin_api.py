"""Администрирование организации: журнал аудита, список и создание пользователей.

Действия над конкретным пользователем (изменение, роли, блокировка, сброс пароля и MFA) —
в ``app.user_admin_api`` (подключается к этому же роутеру /admin).
"""

from datetime import datetime
from typing import Any

from fastapi import APIRouter, Depends, Query, Request, Response, status
from sqlalchemy import Select, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased, selectinload

from app.accounts import groups_by_user, groups_for_ids, roles_for_codes, user_response
from app.audit import add_audit_log
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.exam_group_assignments import assign_group_exams
from app.models import AuditLog, Role, User, UserGroup, UserRole, UserStatus
from app.password_policy import ensure_password_policy
from app.schemas import AuditLogResponse, UserCreateRequest, UserListResponse, UserResponse
from app.security import hash_password_async, temporary_password_deadline
from app.user_admin_api import router as user_admin_router

router = APIRouter(prefix="/admin", tags=["administration"])
# Читатели без users.manage (преподаватель, проктор, комиссия) видят только активных
# пользователей учебных ролей и без полей состояния учётной записи (ТЗ §22, минимизация).
READER_VISIBLE_ROLES = ("STUDENT", "TEACHER", "PROCTOR")


def like_pattern(value: str) -> str:
    escaped = value.strip().lower().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


@router.get("/audit-logs", response_model=list[AuditLogResponse])
async def list_audit_logs(
    response: Response,
    limit: int = 50,
    offset: int = 0,
    action: str | None = Query(default=None, max_length=100),
    object_type: str | None = Query(default=None, max_length=100),
    object_id: str | None = Query(default=None, max_length=36),
    actor_id: str | None = Query(default=None, max_length=36),
    actor: str | None = Query(default=None, max_length=100),
    created_from: datetime | None = None,
    created_to: datetime | None = None,
    principal: Principal = Depends(require_permission("audit.read")),
    db: AsyncSession = Depends(get_db),
) -> list[AuditLogResponse]:
    """Журнал организации, новые записи первыми. ``action`` — префикс кода (``auth.``),
    ``actor`` — поиск по имени или e-mail автора. Всего записей — в ``X-Total-Count``."""
    safe_limit = min(max(limit, 1), 200)
    safe_offset = max(offset, 0)
    actor_user = aliased(User)
    statement = (
        select(AuditLog, actor_user.full_name, actor_user.email)
        .outerjoin(actor_user, actor_user.id == AuditLog.actor_id)
        .where(AuditLog.organization_id == principal.organization_id)
    )
    if action:
        statement = statement.where(AuditLog.action.like(like_pattern(action)[1:], escape="\\"))
    if object_type:
        statement = statement.where(AuditLog.object_type == object_type)
    if object_id:
        statement = statement.where(AuditLog.object_id == object_id)
    if actor_id:
        statement = statement.where(AuditLog.actor_id == actor_id)
    if actor:
        pattern = like_pattern(actor)
        statement = statement.where(
            or_(
                func.lower(actor_user.full_name).like(pattern, escape="\\"),
                func.lower(actor_user.email).like(pattern, escape="\\"),
            )
        )
    if created_from:
        statement = statement.where(AuditLog.created_at >= created_from)
    if created_to:
        statement = statement.where(AuditLog.created_at <= created_to)
    total = await db.scalar(select(func.count()).select_from(statement.subquery()))
    response.headers["X-Total-Count"] = str(int(total or 0))
    rows = await db.execute(
        statement.order_by(AuditLog.created_at.desc(), AuditLog.id.desc())
        .limit(safe_limit)
        .offset(safe_offset)
    )
    # Снимки вопросов в аудите содержат эталон ответа; журнал читают и проктор, и комиссия,
    # которым ключ не положен (правки вопросов опубликованных экзаменов раскрыли бы его).
    hide_keys = "questions.manage" not in principal.permissions
    items: list[AuditLogResponse] = []
    for log, actor_name, actor_email in rows:
        item = AuditLogResponse.model_validate(log)
        item.actor_name = actor_name
        item.actor_email = actor_email
        if hide_keys:
            item.old_values = redact_answer_keys(item.old_values)
            item.new_values = redact_answer_keys(item.new_values)
        items.append(item)
    return items


ANSWER_KEY_FIELDS = frozenset({"correct_answer", "correct_answer_json"})


def redact_answer_keys(values: Any) -> Any:
    if isinstance(values, dict):
        return {
            key: "***" if key in ANSWER_KEY_FIELDS else redact_answer_keys(value)
            for key, value in values.items()
        }
    if isinstance(values, list):
        return [redact_answer_keys(item) for item in values]
    return values


def filtered_users(
    organization_id: str,
    *,
    role: str | None,
    q: str | None,
    group_id: str | None,
    user_status: str | None,
    detailed: bool,
) -> Select[tuple[User]]:
    statement = select(User).where(User.organization_id == organization_id)
    role_filter = select(UserRole.user_id).join(Role, Role.id == UserRole.role_id)
    if role:
        statement = statement.where(User.id.in_(role_filter.where(Role.code == role.upper())))
    if not detailed:
        statement = statement.where(
            User.status == UserStatus.ACTIVE,
            User.id.in_(role_filter.where(Role.code.in_(READER_VISIBLE_ROLES))),
        )
    if group_id:
        statement = statement.where(
            User.id.in_(select(UserGroup.user_id).where(UserGroup.group_id == group_id))
        )
    if user_status:
        statement = statement.where(User.status == user_status.upper())
    if q:
        pattern = like_pattern(q)
        statement = statement.where(
            or_(
                func.lower(User.email).like(pattern, escape="\\"),
                func.lower(User.full_name).like(pattern, escape="\\"),
            )
        )
    return statement


@router.get("/users", response_model=UserListResponse)
async def list_users(
    role: str | None = Query(default=None, max_length=64),
    q: str | None = Query(default=None, max_length=100),
    group_id: str | None = Query(default=None, max_length=36),
    status_filter: str | None = Query(
        default=None, alias="status", pattern="^(?i:active|disabled)$"
    ),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    principal: Principal = Depends(require_permission("users.read")),
    db: AsyncSession = Depends(get_db),
) -> UserListResponse:
    """Список пользователей организации (администрирование, назначения, выбор сотрудников)."""
    detailed = "users.manage" in principal.permissions
    statement = filtered_users(
        principal.organization_id,
        role=role,
        q=q,
        group_id=group_id,
        user_status=status_filter,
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
    return UserListResponse(
        items=[
            user_response(
                user,
                groups=groups.get(user.id),
                detailed=detailed,
                profile=principal.processing_profile,
            )
            for user in users
        ],
        total=int(total or 0),
        limit=limit,
        offset=offset,
    )


@router.post("/users", response_model=UserResponse, status_code=status.HTTP_201_CREATED)
async def create_user(
    payload: UserCreateRequest,
    request: Request,
    principal: Principal = Depends(require_permission("users.create")),
    db: AsyncSession = Depends(get_db),
) -> UserResponse:
    actor_id, organization_id = principal.user.id, principal.organization_id
    email = str(payload.email).lower()
    ensure_password_policy(payload.password, email)
    roles = await roles_for_codes(db, organization_id, payload.role_codes)
    group_ids = await groups_for_ids(db, organization_id, payload.group_ids)
    encoded = await hash_password_async(payload.password)
    user = User(
        organization_id=organization_id,
        email=email,
        full_name=" ".join(payload.full_name.split()),
        password_hash=encoded,
        roles=roles,
        must_change_password=payload.must_change_password,
        temporary_password_expires_at=(
            temporary_password_deadline() if payload.must_change_password else None
        ),
    )
    db.add(user)
    try:
        await db.flush()
    except IntegrityError as exc:
        await db.rollback()
        raise api_error(status.HTTP_409_CONFLICT, "USER_EXISTS", "User already exists") from exc
    user_id = user.id
    for group_id in group_ids:
        db.add(UserGroup(user_id=user_id, group_id=group_id))
    await assign_group_exams(db, organization_id, [(user_id, group_id) for group_id in group_ids])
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
            "roles": sorted(role.code for role in roles),
            "groups": group_ids,
            "must_change_password": payload.must_change_password,
        },
    )
    await db.commit()
    groups = await groups_by_user(db, [user_id])
    return user_response(user, groups=groups[user_id], profile=principal.processing_profile)


router.include_router(user_admin_router)

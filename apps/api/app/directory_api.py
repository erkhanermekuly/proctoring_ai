"""Студенты из Active Directory университета для групп (app.ad_auth).

Преподаватель находит студента в каталоге по логину или ФИО и добавляет его в свою группу до
первого входа студента: учётная запись создаётся сразу (роль STUDENT, без локального пароля —
студент входит паролем AD). Поиск идёт только внутри ``AD_STUDENT_DN`` и только для
организации, к которой относится вход через AD (``AD_ORGANIZATION_SLUG``). Созданная так
учётная запись связана с каталогом (аудит ``ad_auth.LINKED_ACTION``): преподаватель не выдаёт
ей локальный пароль и не удаляет её (groups_api.may_take_over_account).
"""

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload
from starlette.concurrency import run_in_threadpool

from app import ad_auth
from app.accounts import roles_for_codes
from app.audit import add_audit_log
from app.auth_api import unusable_password_hash
from app.config import get_settings
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.groups_api import (
    ALL_GROUPS,
    OWN_GROUPS,
    STUDENT_ROLE,
    add_to_group,
    ensure_students,
    load_managed_group,
    manages_all_groups,
    member_count,
)
from app.models import Organization, User, UserGroup, UserStatus
from app.rate_limit import RateLimiter, get_rate_limiter, rate_limited_error
from app.schemas_directory import (
    DirectoryStatusResponse,
    DirectoryStudent,
    DirectoryStudentList,
    DirectoryStudentsRequest,
    DirectoryStudentsResult,
)
from app.schemas_exams import error_responses

router = APIRouter(prefix="/admin", tags=["groups"])
# Поиск идёт в контроллер домена университета: не чаще, чем нужно человеку за клавиатурой.
SEARCH_LIMIT_PER_MINUTE = 30


async def directory_enabled(db: AsyncSession, principal: Principal) -> bool:
    settings = get_settings()
    if not ad_auth.students_enabled(settings):
        return False
    slug = await db.scalar(
        select(Organization.slug).where(Organization.id == principal.organization_id)
    )
    return slug is not None and ad_auth.applies_to(settings, slug)


async def require_directory(db: AsyncSession, principal: Principal) -> None:
    if not await directory_enabled(db, principal):
        raise api_error(
            status.HTTP_404_NOT_FOUND,
            "DIRECTORY_NOT_CONFIGURED",
            "Search in the university directory is not configured for this organization",
        )


def directory_unavailable() -> HTTPException:
    return api_error(
        status.HTTP_503_SERVICE_UNAVAILABLE,
        "DIRECTORY_UNAVAILABLE",
        "The university directory is unavailable; try again later",
    )


async def accounts_by_email(
    db: AsyncSession, organization_id: str, emails: list[str]
) -> dict[str, User]:
    if not emails:
        return {}
    users = await db.scalars(
        select(User)
        .where(User.organization_id == organization_id, User.email.in_(emails))
        .options(selectinload(User.roles))
    )
    return {user.email: user for user in users}


def is_active_student(user: User) -> bool:
    return user.status == UserStatus.ACTIVE and any(
        role.code == STUDENT_ROLE for role in user.roles
    )


@router.get("/directory", response_model=DirectoryStatusResponse)
async def directory_status(
    principal: Principal = Depends(require_permission(ALL_GROUPS, OWN_GROUPS)),
    db: AsyncSession = Depends(get_db),
) -> DirectoryStatusResponse:
    """Показывать ли поиск студентов в AD в разделе групп."""
    return DirectoryStatusResponse(enabled=await directory_enabled(db, principal))


@router.get(
    "/groups/{group_id}/directory-students",
    response_model=DirectoryStudentList,
    responses=error_responses(
        {
            404: ["GROUP_NOT_FOUND", "DIRECTORY_NOT_CONFIGURED"],
            429: ["RATE_LIMITED"],
            503: ["DIRECTORY_UNAVAILABLE"],
        }
    ),
)
async def search_directory_students(
    group_id: str,
    q: str = Query(min_length=2, max_length=100),
    principal: Principal = Depends(require_permission(ALL_GROUPS, OWN_GROUPS)),
    db: AsyncSession = Depends(get_db),
    limiter: RateLimiter = Depends(get_rate_limiter),
) -> DirectoryStudentList:
    """Студенты из AD по началу логина, имени или фамилии (не больше 20)."""
    await load_managed_group(db, principal, group_id)
    return await student_matches(q, principal, db, limiter, group_id)


@router.get("/directory-students", response_model=DirectoryStudentList)
async def search_exam_students(
    q: str = Query(min_length=2, max_length=100),
    principal: Principal = Depends(require_permission("exams.manage")),
    db: AsyncSession = Depends(get_db),
    limiter: RateLimiter = Depends(get_rate_limiter),
) -> DirectoryStudentList:
    return await student_matches(q, principal, db, limiter, None)


async def student_matches(
    q: str, principal: Principal, db: AsyncSession, limiter: RateLimiter, group_id: str | None
) -> DirectoryStudentList:
    organization_id = principal.organization_id
    teacher = group_id is None or not manages_all_groups(principal)
    await require_directory(db, principal)
    decision = await limiter.consume(
        f"directory-search:{principal.user.id}", SEARCH_LIMIT_PER_MINUTE, 60
    )
    if decision.limited:
        raise rate_limited_error(decision.retry_after)
    await db.commit()  # запрос к каталогу — без открытой транзакции
    try:
        found, truncated = await run_in_threadpool(ad_auth.search_students, q, get_settings())
    except ad_auth.DirectoryUnavailable:
        raise directory_unavailable() from None
    accounts = await accounts_by_email(db, organization_id, [person.email for person in found])
    account_ids = [user.id for user in accounts.values()]
    members = (
        set(
            await db.scalars(
                select(UserGroup.user_id).where(
                    UserGroup.group_id == group_id, UserGroup.user_id.in_(account_ids)
                )
            )
        )
        if group_id and account_ids
        else set()
    )
    items = []
    for person in found:
        user = accounts.get(person.email)
        items.append(
            DirectoryStudent(
                login=person.login,
                full_name=person.full_name,
                email=person.email,
                user_id=user.id if user else None,
                in_group=user is not None and user.id in members,
                addable=user is None or not teacher or is_active_student(user),
            )
        )
    return DirectoryStudentList(items=items, truncated=truncated)


@router.post(
    "/groups/{group_id}/directory-students",
    response_model=DirectoryStudentsResult,
    responses=error_responses(
        {
            404: ["GROUP_NOT_FOUND", "DIRECTORY_NOT_CONFIGURED"],
            409: ["MEMBERSHIP_CONFLICT"],
            422: ["DIRECTORY_STUDENT_NOT_FOUND", "USER_NOT_STUDENT"],
            503: ["DIRECTORY_UNAVAILABLE"],
        }
    ),
)
async def add_directory_students(
    group_id: str,
    payload: DirectoryStudentsRequest,
    request: Request,
    principal: Principal = Depends(require_permission(ALL_GROUPS, OWN_GROUPS)),
    db: AsyncSession = Depends(get_db),
) -> DirectoryStudentsResult:
    """Студенты AD (по логинам) в группу; учётные записи тех, кто ещё не входил, создаются.

    Логины заново проверяются в каталоге: в группу попадают только студенты AD_STUDENT_DN."""
    actor_id, organization_id = principal.user.id, principal.organization_id
    await load_managed_group(db, principal, group_id)
    requested, created = await resolve_students(db, principal, request, payload, group_id)
    added = await add_to_group(db, request, actor_id, organization_id, group_id, requested)
    await db.commit()
    return DirectoryStudentsResult(
        group_id=group_id,
        created=created,
        added=len(added),
        already_members=len(requested) - len(added),
        member_count=await member_count(db, group_id),
    )


async def resolve_students(
    db: AsyncSession,
    principal: Principal,
    request: Request,
    payload: DirectoryStudentsRequest,
    group_id: str | None = None,
) -> tuple[list[str], int]:
    """Verify the student OU again. The caller commits together with the assignment."""
    actor_id, organization_id = principal.user.id, principal.organization_id
    await require_directory(db, principal)
    await db.commit()
    try:
        found = await run_in_threadpool(ad_auth.find_students, payload.logins, get_settings())
    except ad_auth.DirectoryUnavailable:
        raise directory_unavailable() from None
    missing = [login for login in payload.logins if login not in found]
    if missing:
        raise api_error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "DIRECTORY_STUDENT_NOT_FOUND",
            "Some logins are not students of the university directory",
            logins=missing[:50],
        )
    people = list({found[login].email: found[login] for login in payload.logins}.values())
    accounts = await accounts_by_email(db, organization_id, [person.email for person in people])
    # Все отказы — до создания учётных записей, чтобы не оставить их вне группы.
    if accounts and (group_id is None or not manages_all_groups(principal)):
        await ensure_students(db, organization_id, [user.id for user in accounts.values()])
    ids = {email: user.id for email, user in accounts.items()}
    new_people = [person for person in people if person.email not in accounts]
    if new_people:
        await db.commit()
        # Один хеш случайного секрета на всю пачку: локального пароля у записей AD нет.
        password_hash = await unusable_password_hash()
        if group_id:
            await load_managed_group(db, principal, group_id)
        roles = await roles_for_codes(db, organization_id, [STUDENT_ROLE])
        users = []
        for person in new_people:
            user = User(
                organization_id=organization_id,
                email=person.email,
                full_name=person.full_name,
                password_hash=password_hash,
                status=UserStatus.ACTIVE,
            )
            user.roles = list(roles)
            users.append(user)
        try:
            db.add_all(users)
            await db.flush()
        except IntegrityError:
            await db.rollback()
            # Студент вошёл (или добавлен другим преподавателем) прямо сейчас.
            raise api_error(
                status.HTTP_409_CONFLICT, "MEMBERSHIP_CONFLICT", "Retry the request"
            ) from None
        for user, person in zip(users, new_people, strict=True):
            ids[person.email] = user.id
            add_audit_log(
                db,
                request=request,
                action="user.created",
                object_type="user",
                organization_id=organization_id,
                actor_id=actor_id,
                object_id=user.id,
                new_values={
                    "email": person.email,
                    "roles": [STUDENT_ROLE],
                    "groups": [group_id] if group_id else [],
                    "source": "active_directory",
                },
            )
            add_audit_log(
                db,
                request=request,
                action=ad_auth.LINKED_ACTION,
                object_type="user",
                organization_id=organization_id,
                actor_id=actor_id,
                object_id=user.id,
                new_values={"temporary_password_cleared": False},
            )
    return [ids[person.email] for person in people], len(new_people)

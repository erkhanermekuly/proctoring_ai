"""Пользователи, роли, импорт CSV (ТЗ §10; backend — граница доверия, ТЗ §4)."""

from __future__ import annotations

import csv
import io
import secrets
from typing import Any

from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from ..api.deps import CurrentUser
from ..core.audit import write_audit
from ..core.config import settings
from ..core.errors import Conflict, Forbidden, NotFound, ValidationFailed
from ..core.rbac import RoleCode
from ..core.security import hash_password
from ..core.time import utcnow
from ..models.admin import AuditLog
from ..models.auth import Department, Group, GroupMember, Role, User, UserRole
from ..schemas.users import UserCreate, UserUpdate
from . import notifications

USER_LOAD = (selectinload(User.roles).selectinload(UserRole.role),)
AUDIT_FIELDS = ("email", "username", "full_name", "student_id", "locale", "department_id", "accommodations", "attributes", "is_active")


async def _roles_map(db: AsyncSession) -> dict[str, Role]:
    return {r.code: r for r in (await db.execute(select(Role))).scalars().all()}


async def get_user(db: AsyncSession, user: CurrentUser, user_id: str) -> User:
    row = (await db.execute(select(User).options(*USER_LOAD).where(User.id == user_id, User.organization_id == user.organization_id))).scalar_one_or_none()
    if row is None:
        raise NotFound("Пользователь не найден")
    return row


async def user_groups(db: AsyncSession, user_id: str) -> list[dict[str, Any]]:
    rows = (await db.execute(select(Group.id, Group.code, Group.name).join(GroupMember, GroupMember.group_id == Group.id).where(GroupMember.user_id == user_id))).all()
    return [{"id": g_id, "code": code, "name": name} for g_id, code, name in rows]


def to_detail(row: User, groups: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    return {**{k: getattr(row, k) for k in ("id", "organization_id", "email", "username", "full_name", "locale", "is_active", "mfa_enabled", "auth_provider", "external_id", "student_id", "department_id", "accommodations", "attributes", "last_login_at", "locked_until", "created_at", "updated_at")}, "roles": row.role_codes, "groups": groups or [], "has_reference_photo": bool(row.reference_photo_media_id)}


async def list_users(db: AsyncSession, user: CurrentUser, *, role: str | None = None, group: str | None = None, search: str | None = None, is_active: bool | None = None, department_id: str | None = None, page: int = 1, page_size: int = 50) -> tuple[list[User], int]:
    stmt = select(User).options(*USER_LOAD).where(User.organization_id == user.organization_id)
    if role:
        stmt = stmt.where(User.id.in_(select(UserRole.user_id).join(Role, Role.id == UserRole.role_id).where(Role.code == role)))
    if group:
        stmt = stmt.where(User.id.in_(select(GroupMember.user_id).join(Group, Group.id == GroupMember.group_id).where(Group.organization_id == user.organization_id, or_(Group.id == group, Group.code == group))))
    if search:
        like = f"%{search.strip()}%"
        stmt = stmt.where(or_(User.email.ilike(like), User.full_name.ilike(like), User.student_id.ilike(like), User.username.ilike(like)))
    if is_active is not None:
        stmt = stmt.where(User.is_active.is_(is_active))
    if department_id:
        stmt = stmt.where(User.department_id == department_id)
    total = (await db.execute(select(func.count()).select_from(stmt.order_by(None).subquery()))).scalar_one()
    rows = (await db.execute(stmt.order_by(User.full_name, User.email).offset((page - 1) * page_size).limit(page_size))).scalars().unique().all()
    return list(rows), total


def _check_role_grant(user: CurrentUser, roles: set[str]) -> None:
    if RoleCode.SUPER_ADMIN in roles:
        if not settings.saas_mode:
            raise ValidationFailed("Роль super_admin доступна только в SaaS-режиме")
        if RoleCode.SUPER_ADMIN not in user.roles:
            raise Forbidden("Назначать super_admin может только super_admin")
    if RoleCode.ADMIN in roles and not user.is_admin():
        raise Forbidden("Назначать роль администратора может только администратор")


async def _ensure_department(db: AsyncSession, user: CurrentUser, department_id: str | None) -> None:
    if department_id and (await db.execute(select(Department.id).where(Department.id == department_id, Department.organization_id == user.organization_id))).scalar_one_or_none() is None:
        raise ValidationFailed("Подразделение не найдено")


async def create_user(db: AsyncSession, user: CurrentUser, data: UserCreate, *, notify_user: bool = True) -> User:
    email = data.email.lower()
    if (await db.execute(select(User.id).where(User.organization_id == user.organization_id, User.email == email))).scalar_one_or_none():
        raise Conflict("Пользователь с таким email уже существует")
    _check_role_grant(user, set(data.roles))
    await _ensure_department(db, user, data.department_id)
    roles = await _roles_map(db)
    row = User(organization_id=user.organization_id, email=email, username=data.username or email.split("@")[0], full_name=data.full_name, password_hash=hash_password(data.password) if data.password else None, locale=data.locale, student_id=data.student_id, department_id=data.department_id, accommodations=data.accommodations, attributes=data.attributes, auth_provider="local")
    db.add(row)
    await db.flush()
    for code in data.roles:
        db.add(UserRole(user_id=row.id, role_id=roles[code].id, granted_by=user.id))
    if data.group_ids:
        groups = (await db.execute(select(Group.id).where(Group.organization_id == user.organization_id, Group.id.in_(data.group_ids)))).scalars().all()
        if len(groups) != len(set(data.group_ids)):
            raise ValidationFailed("Одна из групп не найдена")
        for gid in groups:
            db.add(GroupMember(group_id=gid, user_id=row.id))
    await db.flush()
    await write_audit(db, action="user.create", object_type="user", object_id=row.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, new_values={"email": email, "full_name": data.full_name, "roles": data.roles, "student_id": data.student_id}, ip=user.ip, user_agent=user.user_agent)
    if notify_user:
        await notifications.notify(db, organization_id=user.organization_id, user_id=row.id, channel="email", template="account_created", context={"login": email}, locale=data.locale)
    return await get_user(db, user, row.id)


async def update_user(db: AsyncSession, user: CurrentUser, user_id: str, data: UserUpdate) -> User:
    row = await get_user(db, user, user_id)
    changes = data.model_dump(exclude_unset=True)
    if "email" in changes and changes["email"]:
        changes["email"] = changes["email"].lower()
        if changes["email"] != row.email and (await db.execute(select(User.id).where(User.organization_id == user.organization_id, User.email == changes["email"]))).scalar_one_or_none():
            raise Conflict("Пользователь с таким email уже существует")
    if "department_id" in changes:
        await _ensure_department(db, user, changes["department_id"])
    old = {k: getattr(row, k) for k in changes}
    for k, v in changes.items():
        setattr(row, k, v)
    db.add(row)
    await write_audit(db, action="user.update", object_type="user", object_id=row.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values=old, new_values=changes, ip=user.ip, user_agent=user.user_agent)
    return row


async def change_roles(db: AsyncSession, user: CurrentUser, user_id: str, *, add: list[str], remove: list[str]) -> User:
    row = await get_user(db, user, user_id)
    _check_role_grant(user, set(add) | set(remove))
    if row.id == user.id and RoleCode.ADMIN in remove:
        raise ValidationFailed("Нельзя снять роль администратора с самого себя")
    roles = await _roles_map(db)
    before = row.role_codes
    current = {ur.role.code: ur for ur in row.roles}
    for code in add:
        if code not in current:
            db.add(UserRole(user_id=row.id, role_id=roles[code].id, granted_by=user.id))
    for code in remove:
        if code in current:
            await db.delete(current[code])
    await db.flush()
    db.expire(row, ["roles"])
    row = await get_user(db, user, user_id)
    if not row.role_codes:
        raise ValidationFailed("У пользователя должна остаться хотя бы одна роль")
    await write_audit(db, action="user.roles_change", object_type="user", object_id=row.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values={"roles": before}, new_values={"roles": row.role_codes}, ip=user.ip, user_agent=user.user_agent)
    return row


async def set_active(db: AsyncSession, user: CurrentUser, user_id: str, *, active: bool, reason: str | None = None) -> User:
    row = await get_user(db, user, user_id)
    if row.id == user.id and not active:
        raise ValidationFailed("Нельзя деактивировать самого себя")
    old = row.is_active
    row.is_active = active
    if not active:
        from .auth import logout

        await logout(db, raw_token=None, user_id=row.id, everywhere=True)
    db.add(row)
    await write_audit(db, action="user.activate" if active else "user.deactivate", object_type="user", object_id=row.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values={"is_active": old}, new_values={"is_active": active, "reason": reason}, ip=user.ip, user_agent=user.user_agent)
    return row


def generate_temporary_password() -> str:
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789"
    core = "".join(secrets.choice(alphabet) for _ in range(12))
    return f"{core}-{secrets.choice('!@#$%')}{secrets.randbelow(10)}"


async def reset_password(db: AsyncSession, user: CurrentUser, user_id: str) -> tuple[User, str]:
    row = await get_user(db, user, user_id)
    if row.auth_provider not in ("local", "platonus"):
        raise ValidationFailed("Пароль пользователя SSO/LDAP управляется внешней системой")
    temp = generate_temporary_password()
    row.password_hash = hash_password(temp)
    row.password_changed_at = None  # признак обязательной смены при первом входе
    row.failed_logins, row.locked_until = 0, None
    row.attributes = {**(row.attributes or {}), "must_change_password": True}
    from .auth import logout

    await logout(db, raw_token=None, user_id=row.id, everywhere=True)
    db.add(row)
    await write_audit(db, action="user.password_reset", object_type="user", object_id=row.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, details={"sessions_revoked": True}, ip=user.ip, user_agent=user.user_agent)
    await notifications.notify(db, organization_id=user.organization_id, user_id=row.id, channel="email", template="password_reset", context={})
    return row, temp


REQUIRED_COLUMNS = {"email", "full_name"}
IMPORTABLE_ROLES = {RoleCode.STUDENT.value, RoleCode.TEACHER.value, RoleCode.PROCTOR.value, RoleCode.COMMITTEE.value}


async def import_csv(db: AsyncSession, user: CurrentUser, content: bytes, *, default_role: str = "student") -> dict[str, Any]:
    """CSV: email, full_name, student_id, group_code, role[, username, locale, department_code]. Группы создаются по code."""
    text = content.decode("utf-8-sig", errors="replace")
    sample = text[:2048]
    try:
        dialect = csv.Sniffer().sniff(sample, delimiters=",;\t")
    except csv.Error:
        dialect = csv.excel
    reader = csv.DictReader(io.StringIO(text), dialect=dialect)
    headers = {h.strip().lower() for h in (reader.fieldnames or [])}
    if not REQUIRED_COLUMNS <= headers:
        raise ValidationFailed("CSV должен содержать колонки email и full_name", details={"columns": sorted(headers)})
    roles = await _roles_map(db)
    groups: dict[str, Group] = {g.code: g for g in (await db.execute(select(Group).where(Group.organization_id == user.organization_id))).scalars().all()}
    departments: dict[str, str] = {d.code: d.id for d in (await db.execute(select(Department).where(Department.organization_id == user.organization_id))).scalars().all() if d.code}
    result: dict[str, Any] = {"created": 0, "updated": 0, "skipped": 0, "groups_created": 0, "errors": []}
    for line_no, raw in enumerate(reader, start=2):
        row = {str(k).strip().lower(): (v or "").strip() for k, v in raw.items() if k}
        email = row.get("email", "").lower()
        if not email or "@" not in email or not row.get("full_name"):
            result["errors"].append({"line": line_no, "email": email or None, "error": "Требуются email и full_name"})
            continue
        role = (row.get("role") or default_role).lower()
        if role not in IMPORTABLE_ROLES:
            result["errors"].append({"line": line_no, "email": email, "error": f"Недопустимая роль: {role}"})
            continue
        dep_id = departments.get(row.get("department_code", "")) if row.get("department_code") else None
        existing = (await db.execute(select(User).options(*USER_LOAD).where(User.organization_id == user.organization_id, User.email == email))).scalar_one_or_none()
        if existing is None:
            existing = User(organization_id=user.organization_id, email=email, username=row.get("username") or email.split("@")[0], full_name=row["full_name"], student_id=row.get("student_id") or None, locale=row.get("locale") or "ru", department_id=dep_id, auth_provider="local", attributes={"imported_at": utcnow().isoformat()})
            db.add(existing)
            await db.flush()
            db.add(UserRole(user_id=existing.id, role_id=roles[role].id, granted_by=user.id))
            result["created"] += 1
        else:
            changed = False
            for field, value in (("full_name", row["full_name"]), ("student_id", row.get("student_id") or None), ("department_id", dep_id)):
                if value and getattr(existing, field) != value:
                    setattr(existing, field, value)
                    changed = True
            if role not in existing.role_codes:
                db.add(UserRole(user_id=existing.id, role_id=roles[role].id, granted_by=user.id))
                changed = True
            result["updated" if changed else "skipped"] += 1
            db.add(existing)
        for code in [c.strip() for c in (row.get("group_code") or "").replace(";", ",").split(",") if c.strip()]:
            g = groups.get(code)
            if g is None:
                g = Group(organization_id=user.organization_id, name=code, code=code, source="local")
                db.add(g)
                await db.flush()
                groups[code] = g
                result["groups_created"] += 1
            if (await db.execute(select(GroupMember.id).where(GroupMember.group_id == g.id, GroupMember.user_id == existing.id))).scalar_one_or_none() is None:
                db.add(GroupMember(group_id=g.id, user_id=existing.id))
        await db.flush()
    await write_audit(db, action="user.import", object_type="user", object_id=None, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, new_values={k: v for k, v in result.items() if k != "errors"} | {"errors": len(result["errors"])}, ip=user.ip, user_agent=user.user_agent)
    return result


async def user_audit(db: AsyncSession, user: CurrentUser, user_id: str, *, limit: int = 200) -> list[AuditLog]:
    await get_user(db, user, user_id)
    stmt = select(AuditLog).where(AuditLog.organization_id == user.organization_id, or_((AuditLog.object_type == "user") & (AuditLog.object_id == user_id), AuditLog.actor_id == user_id)).order_by(AuditLog.created_at.desc(), AuditLog.seq.desc()).limit(limit)
    return list((await db.execute(stmt)).scalars().all())

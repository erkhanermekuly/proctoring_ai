"""Организации (tenants), подразделения, группы (ТЗ §4, §10)."""

from __future__ import annotations

from typing import Any

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..api.deps import CurrentUser
from ..core.audit import write_audit
from ..core.config import settings
from ..core.errors import Conflict, Forbidden, NotFound, ValidationFailed
from ..core.rbac import Perm, RoleCode
from ..core.security import hash_password
from ..models.auth import Department, Group, GroupMember, Organization, Role, User, UserRole
from ..schemas.organizations import (
    DepartmentCreate,
    DepartmentUpdate,
    GroupCreate,
    GroupUpdate,
    OrganizationAdminUpdate,
    OrganizationCreate,
    OrganizationSelfUpdate,
)


# ------------------------------------------------------------------ organization
async def get_my_org(db: AsyncSession, user: CurrentUser) -> Organization:
    org = (await db.execute(select(Organization).where(Organization.id == user.organization_id))).scalar_one_or_none()
    if org is None:
        raise NotFound("Организация не найдена")
    return org


async def update_my_org(db: AsyncSession, user: CurrentUser, data: OrganizationSelfUpdate) -> Organization:
    org = await get_my_org(db, user)
    changes = data.model_dump(exclude_unset=True)
    if "branding" in changes and settings.saas_mode and not user.has(Perm.BRANDING_MANAGE):
        raise Forbidden("Изменение branding в SaaS-режиме требует права branding:manage")
    old = {k: getattr(org, k) for k in changes}
    for k, v in changes.items():
        setattr(org, k, v)
    db.add(org)
    await write_audit(db, action="organization.update", object_type="organization", object_id=org.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values=old, new_values=changes, ip=user.ip, user_agent=user.user_agent)
    return org


def _require_saas(user: CurrentUser) -> None:
    if not settings.saas_mode:
        raise Forbidden("Управление tenants доступно только в SaaS-режиме", code="saas_only")
    if RoleCode.SUPER_ADMIN not in user.roles:
        raise Forbidden("Требуется роль super_admin")


async def list_orgs(db: AsyncSession, user: CurrentUser) -> list[Organization]:
    _require_saas(user)
    return list((await db.execute(select(Organization).order_by(Organization.name))).scalars().all())


async def create_org(db: AsyncSession, user: CurrentUser, data: OrganizationCreate) -> Organization:
    _require_saas(user)
    if (await db.execute(select(Organization.id).where(Organization.slug == data.slug))).scalar_one_or_none():
        raise Conflict("Организация с таким slug уже существует")
    org = Organization(name=data.name, slug=data.slug, locale_default=data.locale_default, timezone=data.timezone, branding=data.branding, limits=data.limits, settings=data.settings)
    db.add(org)
    await db.flush()
    if data.admin_email and data.admin_password:
        role = (await db.execute(select(Role).where(Role.code == RoleCode.ADMIN))).scalar_one()
        admin = User(organization_id=org.id, email=data.admin_email.lower(), username=data.admin_email.split("@")[0], full_name="Администратор", password_hash=hash_password(data.admin_password), locale=data.locale_default)
        db.add(admin)
        await db.flush()
        db.add(UserRole(user_id=admin.id, role_id=role.id, granted_by=user.id))
    await write_audit(db, action="organization.create", object_type="organization", object_id=org.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, new_values={"name": data.name, "slug": data.slug, "limits": data.limits}, ip=user.ip, user_agent=user.user_agent)
    return org


async def update_org(db: AsyncSession, user: CurrentUser, org_id: str, data: OrganizationAdminUpdate) -> Organization:
    _require_saas(user)
    org = (await db.execute(select(Organization).where(Organization.id == org_id))).scalar_one_or_none()
    if org is None:
        raise NotFound("Организация не найдена")
    changes = data.model_dump(exclude_unset=True)
    old = {k: getattr(org, k) for k in changes}
    for k, v in changes.items():
        setattr(org, k, v)
    db.add(org)
    await write_audit(db, action="organization.update", object_type="organization", object_id=org.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values=old, new_values=changes, ip=user.ip, user_agent=user.user_agent)
    return org


# ------------------------------------------------------------------ departments
async def list_departments(db: AsyncSession, user: CurrentUser) -> list[Department]:
    return list((await db.execute(select(Department).where(Department.organization_id == user.organization_id).order_by(Department.name))).scalars().all())


async def get_department(db: AsyncSession, user: CurrentUser, dep_id: str) -> Department:
    row = (await db.execute(select(Department).where(Department.id == dep_id, Department.organization_id == user.organization_id))).scalar_one_or_none()
    if row is None:
        raise NotFound("Подразделение не найдено")
    return row


async def create_department(db: AsyncSession, user: CurrentUser, data: DepartmentCreate) -> Department:
    if data.parent_id:
        await get_department(db, user, data.parent_id)
    if data.code and (await db.execute(select(Department.id).where(Department.organization_id == user.organization_id, Department.code == data.code))).scalar_one_or_none():
        raise Conflict("Подразделение с таким кодом уже существует")
    row = Department(organization_id=user.organization_id, **data.model_dump())
    db.add(row)
    await db.flush()
    await write_audit(db, action="department.create", object_type="department", object_id=row.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, new_values=data.model_dump(), ip=user.ip, user_agent=user.user_agent)
    return row


async def update_department(db: AsyncSession, user: CurrentUser, dep_id: str, data: DepartmentUpdate) -> Department:
    row = await get_department(db, user, dep_id)
    changes = data.model_dump(exclude_unset=True)
    if changes.get("parent_id"):
        if changes["parent_id"] == row.id:
            raise ValidationFailed("Подразделение не может быть родителем самого себя")
        await get_department(db, user, changes["parent_id"])
    old = {k: getattr(row, k) for k in changes}
    for k, v in changes.items():
        setattr(row, k, v)
    db.add(row)
    await write_audit(db, action="department.update", object_type="department", object_id=row.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values=old, new_values=changes, ip=user.ip, user_agent=user.user_agent)
    return row


async def delete_department(db: AsyncSession, user: CurrentUser, dep_id: str) -> None:
    row = await get_department(db, user, dep_id)
    await db.delete(row)
    await write_audit(db, action="department.delete", object_type="department", object_id=dep_id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values={"name": row.name, "code": row.code}, ip=user.ip, user_agent=user.user_agent)


# ------------------------------------------------------------------ groups
async def _member_counts(db: AsyncSession, group_ids: list[str]) -> dict[str, int]:
    if not group_ids:
        return {}
    rows = (await db.execute(select(GroupMember.group_id, func.count()).where(GroupMember.group_id.in_(group_ids)).group_by(GroupMember.group_id))).all()
    return {gid: int(c) for gid, c in rows}


def group_out(g: Group, count: int) -> dict[str, Any]:
    return {"id": g.id, "organization_id": g.organization_id, "department_id": g.department_id, "name": g.name, "code": g.code, "external_id": g.external_id, "source": g.source, "member_count": count, "created_at": g.created_at}


async def list_groups(db: AsyncSession, user: CurrentUser, *, search: str | None = None, department_id: str | None = None, page: int = 1, page_size: int = 50) -> tuple[list[dict[str, Any]], int]:
    stmt = select(Group).where(Group.organization_id == user.organization_id)
    if search:
        like = f"%{search}%"
        stmt = stmt.where((Group.name.ilike(like)) | (Group.code.ilike(like)))
    if department_id:
        stmt = stmt.where(Group.department_id == department_id)
    total = (await db.execute(select(func.count()).select_from(stmt.subquery()))).scalar_one()
    rows = list((await db.execute(stmt.order_by(Group.code).offset((page - 1) * page_size).limit(page_size))).scalars().all())
    counts = await _member_counts(db, [g.id for g in rows])
    return [group_out(g, counts.get(g.id, 0)) for g in rows], total


async def get_group(db: AsyncSession, user: CurrentUser, group_id: str) -> Group:
    row = (await db.execute(select(Group).where(Group.id == group_id, Group.organization_id == user.organization_id))).scalar_one_or_none()
    if row is None:
        raise NotFound("Группа не найдена")
    return row


async def group_detail(db: AsyncSession, user: CurrentUser, group_id: str) -> dict[str, Any]:
    g = await get_group(db, user, group_id)
    return group_out(g, (await _member_counts(db, [g.id])).get(g.id, 0))


async def create_group(db: AsyncSession, user: CurrentUser, data: GroupCreate) -> dict[str, Any]:
    if (await db.execute(select(Group.id).where(Group.organization_id == user.organization_id, Group.code == data.code))).scalar_one_or_none():
        raise Conflict("Группа с таким кодом уже существует")
    if data.department_id:
        await get_department(db, user, data.department_id)
    g = Group(organization_id=user.organization_id, source="local", **data.model_dump())
    db.add(g)
    await db.flush()
    await write_audit(db, action="group.create", object_type="group", object_id=g.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, new_values=data.model_dump(), ip=user.ip, user_agent=user.user_agent)
    return group_out(g, 0)


async def update_group(db: AsyncSession, user: CurrentUser, group_id: str, data: GroupUpdate) -> dict[str, Any]:
    g = await get_group(db, user, group_id)
    changes = data.model_dump(exclude_unset=True)
    if changes.get("code") and changes["code"] != g.code and (await db.execute(select(Group.id).where(Group.organization_id == user.organization_id, Group.code == changes["code"]))).scalar_one_or_none():
        raise Conflict("Группа с таким кодом уже существует")
    if changes.get("department_id"):
        await get_department(db, user, changes["department_id"])
    old = {k: getattr(g, k) for k in changes}
    for k, v in changes.items():
        setattr(g, k, v)
    db.add(g)
    await write_audit(db, action="group.update", object_type="group", object_id=g.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values=old, new_values=changes, ip=user.ip, user_agent=user.user_agent)
    return group_out(g, (await _member_counts(db, [g.id])).get(g.id, 0))


async def delete_group(db: AsyncSession, user: CurrentUser, group_id: str) -> None:
    g = await get_group(db, user, group_id)
    await db.delete(g)
    await write_audit(db, action="group.delete", object_type="group", object_id=group_id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values={"code": g.code, "name": g.name}, ip=user.ip, user_agent=user.user_agent)


async def group_members(db: AsyncSession, user: CurrentUser, group_id: str) -> list[dict[str, Any]]:
    await get_group(db, user, group_id)
    rows = (await db.execute(select(GroupMember, User).join(User, User.id == GroupMember.user_id).where(GroupMember.group_id == group_id).order_by(User.full_name))).all()
    return [{"user_id": u.id, "email": u.email, "full_name": u.full_name, "student_id": u.student_id, "is_active": u.is_active, "joined_at": gm.joined_at} for gm, u in rows]


async def add_members(db: AsyncSession, user: CurrentUser, group_id: str, user_ids: list[str]) -> int:
    g = await get_group(db, user, group_id)
    valid = set((await db.execute(select(User.id).where(User.organization_id == user.organization_id, User.id.in_(user_ids)))).scalars().all())
    if len(valid) != len(set(user_ids)):
        raise ValidationFailed("Один из пользователей не найден в организации")
    existing = set((await db.execute(select(GroupMember.user_id).where(GroupMember.group_id == g.id, GroupMember.user_id.in_(valid)))).scalars().all())
    added = 0
    for uid in valid - existing:
        db.add(GroupMember(group_id=g.id, user_id=uid))
        added += 1
    await db.flush()
    await write_audit(db, action="group.members_add", object_type="group", object_id=g.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, new_values={"user_ids": sorted(valid - existing)}, ip=user.ip, user_agent=user.user_agent)
    return added


async def remove_member(db: AsyncSession, user: CurrentUser, group_id: str, user_id: str) -> None:
    g = await get_group(db, user, group_id)
    gm = (await db.execute(select(GroupMember).where(GroupMember.group_id == g.id, GroupMember.user_id == user_id))).scalar_one_or_none()
    if gm is None:
        raise NotFound("Пользователь не состоит в группе")
    await db.delete(gm)
    await write_audit(db, action="group.members_remove", object_type="group", object_id=g.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values={"user_id": user_id}, ip=user.ip, user_agent=user.user_agent)

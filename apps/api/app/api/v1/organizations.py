"""Организации/tenants, подразделения, группы (ТЗ §4, §10)."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from ...core.db import get_db
from ...core.rbac import Perm
from ...schemas.common import OkResponse, Page
from ...schemas.organizations import (
    DepartmentCreate,
    DepartmentOut,
    DepartmentUpdate,
    GroupCreate,
    GroupMemberOut,
    GroupMembersAdd,
    GroupOut,
    GroupUpdate,
    OrganizationAdminUpdate,
    OrganizationCreate,
    OrganizationOut,
    OrganizationSelfUpdate,
)
from ...services import organizations as svc
from ..deps import CurrentUser, get_current_user, require

router = APIRouter(prefix="/organizations", tags=["organizations"])


# ------------------------------------------------------------------ my organization
@router.get("/me", response_model=OrganizationOut)
async def my_org(user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")) -> OrganizationOut:
    return OrganizationOut.model_validate(await svc.get_my_org(db, user))


@router.patch("/me", response_model=OrganizationOut)
async def update_my_org(body: OrganizationSelfUpdate, user: CurrentUser = Depends(require(Perm.ORGS_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> OrganizationOut:
    return OrganizationOut.model_validate(await svc.update_my_org(db, user, body))


# ------------------------------------------------------------------ departments
@router.get("/departments", response_model=list[DepartmentOut])
async def list_departments(user: CurrentUser = Depends(require(Perm.USERS_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> list[DepartmentOut]:
    return [DepartmentOut.model_validate(d) for d in await svc.list_departments(db, user)]


@router.post("/departments", response_model=DepartmentOut, status_code=201)
async def create_department(body: DepartmentCreate, user: CurrentUser = Depends(require(Perm.GROUPS_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> DepartmentOut:
    return DepartmentOut.model_validate(await svc.create_department(db, user, body))


@router.get("/departments/{dep_id}", response_model=DepartmentOut)
async def get_department(dep_id: str, user: CurrentUser = Depends(require(Perm.USERS_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> DepartmentOut:
    return DepartmentOut.model_validate(await svc.get_department(db, user, dep_id))


@router.patch("/departments/{dep_id}", response_model=DepartmentOut)
async def update_department(dep_id: str, body: DepartmentUpdate, user: CurrentUser = Depends(require(Perm.GROUPS_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> DepartmentOut:
    return DepartmentOut.model_validate(await svc.update_department(db, user, dep_id, body))


@router.delete("/departments/{dep_id}", response_model=OkResponse)
async def delete_department(dep_id: str, user: CurrentUser = Depends(require(Perm.GROUPS_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> OkResponse:
    await svc.delete_department(db, user, dep_id)
    return OkResponse(message="Подразделение удалено")


# ------------------------------------------------------------------ groups
@router.get("/groups", response_model=Page[GroupOut])
async def list_groups(search: str | None = None, department_id: str | None = None, page: int = Query(1, ge=1), page_size: int = Query(50, ge=1, le=500), user: CurrentUser = Depends(require(Perm.USERS_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> Page[GroupOut]:
    rows, total = await svc.list_groups(db, user, search=search, department_id=department_id, page=page, page_size=page_size)
    return Page(items=[GroupOut(**r) for r in rows], total=total, page=page, page_size=page_size)


@router.post("/groups", response_model=GroupOut, status_code=201)
async def create_group(body: GroupCreate, user: CurrentUser = Depends(require(Perm.GROUPS_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> GroupOut:
    return GroupOut(**await svc.create_group(db, user, body))


@router.get("/groups/{group_id}", response_model=GroupOut)
async def get_group(group_id: str, user: CurrentUser = Depends(require(Perm.USERS_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> GroupOut:
    return GroupOut(**await svc.group_detail(db, user, group_id))


@router.patch("/groups/{group_id}", response_model=GroupOut)
async def update_group(group_id: str, body: GroupUpdate, user: CurrentUser = Depends(require(Perm.GROUPS_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> GroupOut:
    return GroupOut(**await svc.update_group(db, user, group_id, body))


@router.delete("/groups/{group_id}", response_model=OkResponse)
async def delete_group(group_id: str, user: CurrentUser = Depends(require(Perm.GROUPS_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> OkResponse:
    await svc.delete_group(db, user, group_id)
    return OkResponse(message="Группа удалена")


@router.get("/groups/{group_id}/members", response_model=list[GroupMemberOut])
async def group_members(group_id: str, user: CurrentUser = Depends(require(Perm.USERS_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> list[GroupMemberOut]:
    return [GroupMemberOut(**m) for m in await svc.group_members(db, user, group_id)]


@router.post("/groups/{group_id}/members", response_model=OkResponse)
async def add_members(group_id: str, body: GroupMembersAdd, user: CurrentUser = Depends(require(Perm.GROUPS_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> OkResponse:
    added = await svc.add_members(db, user, group_id, body.user_ids)
    return OkResponse(message="Участники добавлены", data={"added": added})


@router.delete("/groups/{group_id}/members/{user_id}", response_model=OkResponse)
async def remove_member(group_id: str, user_id: str, user: CurrentUser = Depends(require(Perm.GROUPS_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> OkResponse:
    await svc.remove_member(db, user, group_id, user_id)
    return OkResponse(message="Участник удалён из группы")


# ------------------------------------------------------------------ tenants (SaaS, super_admin)
@router.get("", response_model=list[OrganizationOut])
async def list_orgs(user: CurrentUser = Depends(require(Perm.TENANTS_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> list[OrganizationOut]:
    return [OrganizationOut.model_validate(o) for o in await svc.list_orgs(db, user)]


@router.post("", response_model=OrganizationOut, status_code=201)
async def create_org(body: OrganizationCreate, user: CurrentUser = Depends(require(Perm.TENANTS_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> OrganizationOut:
    return OrganizationOut.model_validate(await svc.create_org(db, user, body))


@router.patch("/{org_id}", response_model=OrganizationOut)
async def update_org(org_id: str, body: OrganizationAdminUpdate, user: CurrentUser = Depends(require(Perm.TENANTS_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> OrganizationOut:
    return OrganizationOut.model_validate(await svc.update_org(db, user, org_id, body))

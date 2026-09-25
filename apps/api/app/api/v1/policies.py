"""Политики прокторинга (ТЗ §10): CRUD с версионированием policy-1.0.N, умолчания по режимам."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from ...core.db import get_db
from ...core.ratelimit import check_rate_limit
from ...core.rbac import Perm
from ...schemas.policies import PolicyCreate, PolicyDefaults, PolicyOut, PolicyUpdate
from ...services import policies as svc
from ..deps import CurrentUser, require

router = APIRouter(prefix="/policies", tags=["policies"])


@router.get("", response_model=list[PolicyOut])
async def list_policies(mode: str | None = None, include_inactive: bool = False, is_template: bool | None = None, user: CurrentUser = Depends(require(Perm.POLICIES_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> list[PolicyOut]:
    """Чтение доступно всем аутентифицированным (преподаватель выбирает политику экзамена, ТЗ §8)."""
    return [PolicyOut.model_validate(p) for p in await svc.list_policies(db, user, mode=mode, include_inactive=include_inactive, is_template=is_template)]


@router.get("/defaults", response_model=PolicyDefaults)
async def defaults(user: CurrentUser = Depends(require(Perm.POLICIES_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> PolicyDefaults:
    return PolicyDefaults(defaults={mode: PolicyOut.model_validate(p) for mode, p in (await svc.defaults(db, user)).items()}, default_mode="HYBRID")


@router.post("", response_model=PolicyOut, status_code=201)
async def create_policy(body: PolicyCreate, user: CurrentUser = Depends(require(Perm.POLICIES_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> PolicyOut:
    await check_rate_limit("admin", user.id)
    return PolicyOut.model_validate(await svc.create_policy(db, user, body))


@router.get("/{policy_id}", response_model=PolicyOut)
async def get_policy(policy_id: str, user: CurrentUser = Depends(require(Perm.POLICIES_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> PolicyOut:
    return PolicyOut.model_validate(await svc.get_policy(db, user, policy_id))


@router.patch("/{policy_id}", response_model=PolicyOut)
async def update_policy(policy_id: str, body: PolicyUpdate, user: CurrentUser = Depends(require(Perm.POLICIES_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> PolicyOut:
    return PolicyOut.model_validate(await svc.update_policy(db, user, policy_id, body))


@router.delete("/{policy_id}", response_model=PolicyOut)
async def deactivate_policy(policy_id: str, user: CurrentUser = Depends(require(Perm.POLICIES_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> PolicyOut:
    return PolicyOut.model_validate(await svc.deactivate_policy(db, user, policy_id))


@router.post("/{policy_id}/set-default", response_model=PolicyOut)
async def set_default(policy_id: str, user: CurrentUser = Depends(require(Perm.POLICIES_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> PolicyOut:
    return PolicyOut.model_validate(await svc.set_default(db, user, policy_id))


__all__ = ["router", "Query"]

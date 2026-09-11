"""Управление локализацией (ТЗ §10, §27). Публичный словарь по локали — без аутентификации (нужен до входа)."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Header
from sqlalchemy.ext.asyncio import AsyncSession

from ...core.db import get_db
from ...core.ratelimit import check_rate_limit
from ...core.rbac import Perm
from ...schemas.common import OkResponse
from ...schemas.localization import LocaleStrings, LocaleStringsPut, LocalizationOverview
from ...services import localization as svc
from ..deps import CurrentUser, get_current_user, require

router = APIRouter(prefix="/localization", tags=["localization"])


@router.get("", response_model=LocalizationOverview)
async def overview(user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")) -> LocalizationOverview:
    return LocalizationOverview(**await svc.overview(db, user))


@router.get("/{locale}", response_model=LocaleStrings)
async def public_strings(locale: str, x_organization: str | None = Header(None, alias="X-Organization"), db: AsyncSession = Depends(get_db, scope="function")) -> LocaleStrings:
    """Публичный словарь переопределений: организация — по заголовку X-Organization (slug) либо первая активная."""
    org = await svc.resolve_org(db, x_organization)
    data = await svc.strings_for(db, org.id if org else None, locale)
    return LocaleStrings(**data, organization=org.slug if org else None)


@router.put("/{locale}", response_model=LocaleStrings)
async def put_strings(locale: str, body: LocaleStringsPut, user: CurrentUser = Depends(require(Perm.LOCALIZATION_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> LocaleStrings:
    await check_rate_limit("admin", user.id)
    return LocaleStrings(**await svc.put_strings(db, user, locale, body.strings))


@router.delete("/{locale}/{key:path}", response_model=OkResponse)
async def delete_key(locale: str, key: str, user: CurrentUser = Depends(require(Perm.LOCALIZATION_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> OkResponse:
    await svc.delete_key(db, user, locale, key)
    return OkResponse(message="Переопределение удалено")

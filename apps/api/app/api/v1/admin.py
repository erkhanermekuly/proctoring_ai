"""Администрирование: системные настройки, retention, consent notice, сводка (ТЗ §10, §21, §22)."""

from __future__ import annotations

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from ...core.db import get_db
from ...core.ratelimit import check_rate_limit
from ...core.rbac import Perm
from ...schemas.admin import AdminSummary, ConsentNotice, ConsentNoticePut, RetentionPut, RetentionRuleOut, SettingOut, SettingsPut
from ...services import settings as svc
from ..deps import CurrentUser, get_current_user, require

router = APIRouter(prefix="/admin", tags=["admin"])


@router.get("/settings", response_model=list[SettingOut])
async def get_settings(user: CurrentUser = Depends(require(Perm.SETTINGS_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> list[SettingOut]:
    return [SettingOut(**s) for s in await svc.list_settings(db, user)]


@router.put("/settings", response_model=list[SettingOut])
async def put_settings(body: SettingsPut, user: CurrentUser = Depends(require(Perm.SETTINGS_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> list[SettingOut]:
    await check_rate_limit("admin", user.id)
    return [SettingOut(**s) for s in await svc.put_settings(db, user, body.settings)]


@router.get("/retention", response_model=list[RetentionRuleOut])
async def get_retention(user: CurrentUser = Depends(require(Perm.RETENTION_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> list[RetentionRuleOut]:
    return [RetentionRuleOut(**r) for r in await svc.list_retention(db, user.organization_id)]


@router.put("/retention", response_model=list[RetentionRuleOut])
async def put_retention(body: RetentionPut, user: CurrentUser = Depends(require(Perm.RETENTION_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> list[RetentionRuleOut]:
    await check_rate_limit("admin", user.id)
    return [RetentionRuleOut(**r) for r in await svc.put_retention(db, user, body.rules)]


@router.get("/consent-notice", response_model=ConsentNotice)
async def get_consent_notice(user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")) -> ConsentNotice:
    """Текст уведомления о прокторинге — доступен любому аутентифицированному (студент видит перед экзаменом, ТЗ §7)."""
    return ConsentNotice(**await svc.get_consent_notice(db, user.organization_id))


@router.put("/consent-notice", response_model=ConsentNotice)
async def put_consent_notice(body: ConsentNoticePut, user: CurrentUser = Depends(require(Perm.SETTINGS_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> ConsentNotice:
    return ConsentNotice(**await svc.put_consent_notice(db, user, body))


@router.get("/summary", response_model=AdminSummary)
async def summary(user: CurrentUser = Depends(require(Perm.SETTINGS_MANAGE, Perm.MONITORING_READ, any_of=True)), db: AsyncSession = Depends(get_db, scope="function")) -> AdminSummary:
    return AdminSummary(**await svc.summary(db, user))

"""Управление локализацией (ТЗ §10, §27): переопределения строк интерфейса ru/kk/en на уровне организации."""

from __future__ import annotations

from typing import Any

from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..api.deps import CurrentUser
from ..core.audit import write_audit
from ..core.errors import NotFound, ValidationFailed
from ..models.admin import LocalizationString
from ..models.auth import Organization
from ..schemas.localization import LOCALES

MAX_VALUE_LEN = 4000


def check_locale(locale: str) -> str:
    if locale not in LOCALES:
        raise ValidationFailed(f"Неподдерживаемая локаль: {locale}", details={"allowed": list(LOCALES)})
    return locale


async def resolve_org(db: AsyncSession, slug: str | None) -> Organization | None:
    """Организация по slug (заголовок X-Organization) либо первая активная — для публичного словаря."""
    stmt = select(Organization).where(Organization.is_active.is_(True))
    if slug:
        stmt = stmt.where(Organization.slug == slug)
    return (await db.execute(stmt.order_by(Organization.created_at))).scalars().first()


async def overview(db: AsyncSession, user: CurrentUser) -> dict[str, Any]:
    rows = (await db.execute(select(LocalizationString).where(or_(LocalizationString.organization_id == user.organization_id, LocalizationString.organization_id.is_(None))).order_by(LocalizationString.locale, LocalizationString.key))).scalars().all()
    overrides: dict[str, dict[str, str]] = {loc: {} for loc in LOCALES}
    entries = []
    for r in rows:
        if r.organization_id is None and r.key in overrides.get(r.locale, {}):
            continue
        overrides.setdefault(r.locale, {})[r.key] = r.value
        entries.append({"locale": r.locale, "key": r.key, "value": r.value, "updated_by": r.updated_by, "updated_at": r.updated_at})
    org = (await db.execute(select(Organization).where(Organization.id == user.organization_id))).scalar_one_or_none()
    return {"locales": list(LOCALES), "default_locale": org.locale_default if org else "ru", "overrides": overrides, "entries": entries}


async def strings_for(db: AsyncSession, organization_id: str | None, locale: str) -> dict[str, Any]:
    check_locale(locale)
    stmt = select(LocalizationString).where(LocalizationString.locale == locale, or_(LocalizationString.organization_id == organization_id, LocalizationString.organization_id.is_(None))).order_by(LocalizationString.organization_id.is_(None).desc())
    rows = (await db.execute(stmt)).scalars().all()
    out: dict[str, str] = {}
    updated = None
    for r in rows:  # глобальные сначала, затем организация перекрывает
        out[r.key] = r.value
        updated = r.updated_at if updated is None or r.updated_at > updated else updated
    return {"locale": locale, "strings": out, "updated_at": updated}


async def put_strings(db: AsyncSession, user: CurrentUser, locale: str, strings: dict[str, str]) -> dict[str, Any]:
    check_locale(locale)
    for k, v in strings.items():
        if not k.strip() or len(k) > 255:
            raise ValidationFailed("Ключ строки должен быть непустым и не длиннее 255 символов")
        if not isinstance(v, str) or len(v) > MAX_VALUE_LEN:
            raise ValidationFailed(f"Значение «{k}» должно быть строкой до {MAX_VALUE_LEN} символов")
    existing = {r.key: r for r in (await db.execute(select(LocalizationString).where(LocalizationString.organization_id == user.organization_id, LocalizationString.locale == locale, LocalizationString.key.in_(list(strings))))).scalars().all()}
    old_values, new_values = {}, {}
    for k, v in strings.items():
        row = existing.get(k)
        if row is not None and row.value == v:
            continue
        old_values[k] = row.value if row else None
        if row is None:
            row = LocalizationString(organization_id=user.organization_id, locale=locale, key=k, value=v)
        row.value, row.updated_by = v, user.id
        db.add(row)
        new_values[k] = v
    await db.flush()
    if new_values:
        await write_audit(db, action="localization.update", object_type="localization", object_id=locale, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values=old_values, new_values=new_values, ip=user.ip, user_agent=user.user_agent)
    return await strings_for(db, user.organization_id, locale)


async def delete_key(db: AsyncSession, user: CurrentUser, locale: str, key: str) -> None:
    check_locale(locale)
    row = (await db.execute(select(LocalizationString).where(LocalizationString.organization_id == user.organization_id, LocalizationString.locale == locale, LocalizationString.key == key))).scalar_one_or_none()
    if row is None:
        raise NotFound("Переопределение не найдено")
    await db.delete(row)
    await write_audit(db, action="localization.delete", object_type="localization", object_id=locale, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values={key: row.value}, ip=user.ip, user_agent=user.user_agent)

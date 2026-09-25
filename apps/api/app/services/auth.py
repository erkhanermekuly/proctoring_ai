"""Auth service: login, refresh rotation, MFA, logout (ТЗ §17 Auth, §22)."""

from __future__ import annotations

import uuid
from datetime import timedelta
from typing import Any

from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from ..core.audit import write_audit
from ..core.config import settings
from ..core.errors import Forbidden, Unauthorized
from ..core.rbac import ADMIN_ROLES
from ..core.security import (
    create_access_token,
    create_mfa_token,
    generate_refresh_token,
    hash_password,
    hash_token,
    needs_rehash,
    verify_mfa_code,
    verify_password,
)
from ..core.time import utcnow
from ..models.auth import Organization, RefreshToken, User, UserRole

LOCK_AFTER_FAILURES = 8
LOCK_MINUTES = 15


async def find_user_for_login(db: AsyncSession, login: str, organization_slug: str | None) -> User | None:
    stmt = select(User).options(selectinload(User.roles).selectinload(UserRole.role))
    if organization_slug:
        stmt = stmt.join(Organization, Organization.id == User.organization_id).where(Organization.slug == organization_slug)
    login_l = login.strip().lower()
    stmt = stmt.where((User.email == login_l) | (User.username == login.strip()))
    rows = (await db.execute(stmt)).scalars().all()
    if len(rows) > 1 and not organization_slug:
        # одинаковый email в разных организациях — требуется явный slug
        raise Unauthorized("Укажите организацию", code="organization_required")
    return rows[0] if rows else None


def _requires_mfa(user: User) -> bool:
    return settings.mfa_required_for_admin and bool(set(user.role_codes) & ADMIN_ROLES)


async def issue_tokens(db: AsyncSession, user: User, *, mfa_passed: bool, ip: str | None, user_agent: str | None, family_id: str | None = None) -> dict[str, Any]:
    raw = generate_refresh_token()
    rt = RefreshToken(
        user_id=user.id,
        family_id=family_id or str(uuid.uuid4()),
        token_hash=hash_token(raw),
        expires_at=utcnow() + timedelta(days=settings.refresh_token_days),
        ip=ip,
        user_agent=(user_agent or "")[:512] or None,
        mfa_passed=mfa_passed,
    )
    db.add(rt)
    await db.flush()
    access = create_access_token(user_id=user.id, organization_id=user.organization_id, roles=user.role_codes, mfa_passed=mfa_passed)
    return {
        "access_token": access,
        "refresh_token": raw,
        "token_type": "bearer",
        "expires_in": settings.access_token_minutes * 60,
        "mfa_required": False,
        "mfa_setup_required": _requires_mfa(user) and not user.mfa_enabled,
    }


async def login(db: AsyncSession, *, login: str, password: str, organization_slug: str | None, ip: str | None, user_agent: str | None) -> dict[str, Any]:
    user = await find_user_for_login(db, login, organization_slug)
    now = utcnow()
    if user is None or user.auth_provider not in ("local", "platonus"):
        # одинаковый ответ, чтобы не раскрывать существование пользователя
        verify_password(password, "$argon2id$v=19$m=65536,t=3,p=2$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
        raise Unauthorized("Неверный логин или пароль", code="invalid_credentials")
    if user.locked_until and user.locked_until > now:
        raise Unauthorized("Учётная запись временно заблокирована", code="account_locked")
    if not user.is_active:
        raise Unauthorized("Учётная запись деактивирована", code="user_inactive")
    if not verify_password(password, user.password_hash):
        user.failed_logins += 1
        if user.failed_logins >= LOCK_AFTER_FAILURES:
            user.locked_until = now + timedelta(minutes=LOCK_MINUTES)
            user.failed_logins = 0
        db.add(user)
        await write_audit(db, action="auth.login_failed", object_type="user", object_id=user.id, actor_id=user.id, organization_id=user.organization_id, ip=ip, user_agent=user_agent)
        await db.commit()  # фиксируем счётчик/аудит до выброса ошибки (get_db откатывает при исключении)
        raise Unauthorized("Неверный логин или пароль", code="invalid_credentials")
    if needs_rehash(user.password_hash or ""):
        user.password_hash = hash_password(password)
    user.failed_logins = 0
    user.locked_until = None
    user.last_login_at = now
    db.add(user)

    if _requires_mfa(user) and user.mfa_enabled:
        await write_audit(db, action="auth.mfa_challenge", object_type="user", object_id=user.id, actor_id=user.id, organization_id=user.organization_id, ip=ip, user_agent=user_agent)
        return {
            "access_token": "",
            "refresh_token": None,
            "token_type": "bearer",
            "expires_in": 0,
            "mfa_required": True,
            "mfa_setup_required": False,
            "mfa_token": create_mfa_token(user_id=user.id),
        }
    tokens = await issue_tokens(db, user, mfa_passed=not _requires_mfa(user), ip=ip, user_agent=user_agent)
    await write_audit(db, action="auth.login", object_type="user", object_id=user.id, actor_id=user.id, actor_role=",".join(user.role_codes), organization_id=user.organization_id, ip=ip, user_agent=user_agent)
    return tokens


async def verify_mfa_login(db: AsyncSession, *, user_id: str, code: str, ip: str | None, user_agent: str | None) -> dict[str, Any]:
    user = (await db.execute(select(User).options(selectinload(User.roles).selectinload(UserRole.role)).where(User.id == user_id))).scalar_one_or_none()
    if user is None or not user.is_active:
        raise Unauthorized("Пользователь не найден", code="user_inactive")
    ok = verify_mfa_code(user.mfa_secret, code)
    if not ok and user.mfa_recovery_hashes:
        h = hash_token(code.strip().lower())
        if h in user.mfa_recovery_hashes:
            user.mfa_recovery_hashes = [x for x in user.mfa_recovery_hashes if x != h]
            db.add(user)
            ok = True
    if not ok:
        await write_audit(db, action="auth.mfa_failed", object_type="user", object_id=user.id, actor_id=user.id, organization_id=user.organization_id, ip=ip, user_agent=user_agent)
        await db.commit()
        raise Unauthorized("Неверный код MFA", code="mfa_invalid")
    tokens = await issue_tokens(db, user, mfa_passed=True, ip=ip, user_agent=user_agent)
    await write_audit(db, action="auth.login", object_type="user", object_id=user.id, actor_id=user.id, actor_role=",".join(user.role_codes), organization_id=user.organization_id, ip=ip, user_agent=user_agent, details={"mfa": True})
    return tokens


async def refresh(db: AsyncSession, *, raw_token: str, ip: str | None, user_agent: str | None) -> dict[str, Any]:
    h = hash_token(raw_token)
    rt = (await db.execute(select(RefreshToken).where(RefreshToken.token_hash == h))).scalar_one_or_none()
    if rt is None:
        raise Unauthorized("Недействительный refresh token", code="refresh_invalid")
    now = utcnow()
    if rt.revoked_at is not None:
        # повторное использование — компрометация семейства, отзываем всё (ТЗ §22 refresh rotation)
        await db.execute(update(RefreshToken).where(RefreshToken.family_id == rt.family_id, RefreshToken.revoked_at.is_(None)).values(revoked_at=now))
        await write_audit(db, action="auth.refresh_reuse_detected", object_type="user", object_id=rt.user_id, actor_id=rt.user_id, organization_id=None, ip=ip, user_agent=user_agent, details={"family_id": rt.family_id})
        await db.commit()
        raise Unauthorized("Refresh token отозван", code="refresh_reused")
    if rt.expires_at < now:
        raise Unauthorized("Срок действия refresh token истёк", code="refresh_expired")
    # Простой сеанса (ТЗ §22). Токен ротируется при каждом обновлении, поэтому created_at
    # действующего токена — это момент последней активности. Отдельное поле и миграция не нужны.
    # Клиентский автовыход (useIdleLogout) срабатывает первым; эта проверка страхует случай,
    # когда вкладку закрыли и вернулись позже: refresh-токен живёт 7 дней и иначе пустил бы обратно.
    if settings.session_idle_minutes > 0 and now - rt.created_at > timedelta(minutes=settings.session_idle_minutes):
        await db.execute(update(RefreshToken).where(RefreshToken.family_id == rt.family_id, RefreshToken.revoked_at.is_(None)).values(revoked_at=now))
        await write_audit(db, action="auth.session_idle_expired", object_type="user", object_id=rt.user_id, actor_id=rt.user_id, organization_id=None, ip=ip, user_agent=user_agent, details={"idle_minutes": settings.session_idle_minutes})
        await db.commit()
        raise Unauthorized("Сеанс завершён из-за бездействия", code="session_idle")
    user = (await db.execute(select(User).options(selectinload(User.roles).selectinload(UserRole.role)).where(User.id == rt.user_id))).scalar_one_or_none()
    if user is None or not user.is_active:
        raise Unauthorized("Пользователь деактивирован", code="user_inactive")
    rt.revoked_at = now
    tokens = await issue_tokens(db, user, mfa_passed=rt.mfa_passed, ip=ip, user_agent=user_agent, family_id=rt.family_id)
    new_rt = (await db.execute(select(RefreshToken).where(RefreshToken.token_hash == hash_token(tokens["refresh_token"])))).scalar_one()
    rt.replaced_by_id = new_rt.id
    db.add(rt)
    return tokens


async def logout(db: AsyncSession, *, raw_token: str | None, user_id: str | None, everywhere: bool = False) -> None:
    now = utcnow()
    if everywhere and user_id:
        await db.execute(update(RefreshToken).where(RefreshToken.user_id == user_id, RefreshToken.revoked_at.is_(None)).values(revoked_at=now))
        return
    if raw_token:
        await db.execute(update(RefreshToken).where(RefreshToken.token_hash == hash_token(raw_token), RefreshToken.revoked_at.is_(None)).values(revoked_at=now))


async def change_password(db: AsyncSession, user: User, *, current: str, new: str, ip: str | None) -> None:
    if not verify_password(current, user.password_hash):
        raise Forbidden("Текущий пароль неверен", code="invalid_credentials")
    user.password_hash = hash_password(new)
    user.password_changed_at = utcnow()
    db.add(user)
    await logout(db, raw_token=None, user_id=user.id, everywhere=True)
    await write_audit(db, action="auth.password_changed", object_type="user", object_id=user.id, actor_id=user.id, organization_id=user.organization_id, ip=ip)

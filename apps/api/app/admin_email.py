"""Self-service administrator login address changes on DEV."""

import asyncio
import secrets
from typing import Annotated

from fastapi import Depends, Request, Response
from pydantic import EmailStr, Field, SecretStr
from redis.exceptions import RedisError
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from app import email_mfa
from app.accounts import end_all_sessions, lock_organization
from app.audit import add_audit_log
from app.config import get_settings
from app.errors import api_error
from app.models import User
from app.organization_settings import DB, Admin, Strict, router, verify
from app.rate_limit import RateLimiter, get_rate_limiter, rate_limited_error
from app.redis_client import get_redis
from app.security import verify_password_async

Limits = Annotated[RateLimiter, Depends(get_rate_limiter)]


class Change(Strict):
    email: EmailStr
    password: SecretStr = Field(min_length=1, max_length=128)


class Confirm(Strict):
    email: EmailStr
    code: str = Field(pattern=r"^[0-9]{6}$")


def available():
    cfg = get_settings()
    return bool(cfg.admin_smtp_host and cfg.admin_smtp_from)


def reserved(email):
    return email.endswith("@dev.example.edu") or email.endswith(".ad.dev.example.edu")


def challenge(user, email):
    return f"admin-change:{user.id}:{user.token_version}:{email}"


async def check_limit(limiter, user, step, limit, seconds):
    result = await limiter.consume(f"admin-change:{step}:{user.id}", limit, seconds)
    if result.limited:
        raise rate_limited_error(result.retry_after)


@router.get("/organization-settings/email")
async def status(p: Admin, response: Response):
    verify(p)
    response.headers["Cache-Control"] = "private, no-store"
    return dict(email=p.user.email, configured=available(), demo=reserved(p.user.email))


@router.post("/organization-settings/email/request")
async def request_change(payload: Change, p: Admin, db: DB, limiter: Limits):
    verify(p)
    user = p.user
    address = str(payload.email).lower()
    if reserved(user.email) or reserved(address) or address == user.email:
        raise api_error(422, "EMAIL_CHANGE_INVALID", "Use a new personal email")
    if not available():
        raise email_mfa.unavailable()
    await check_limit(limiter, user, "password", 5, 600)
    if not await verify_password_async(payload.password.get_secret_value(), user.password_hash):
        raise api_error(422, "CURRENT_PASSWORD_INVALID", "Password incorrect")
    if await db.scalar(
        select(User.id).where(User.organization_id == p.organization_id, User.email == address)
    ):
        raise api_error(409, "USER_EXISTS", "Address in use")
    await check_limit(limiter, user, "send", 1, 60)
    await check_limit(limiter, user, "hour", 5, 3600)
    code = f"{secrets.randbelow(1000000):06d}"
    value = email_mfa.digest(challenge(user, address), user, code)
    try:
        await get_redis().set("admin-change:" + user.id, value, ex=300)
        await asyncio.to_thread(email_mfa.deliver, address, code, change=True)
    except (RedisError, OSError, ValueError) as exc:
        raise email_mfa.unavailable() from exc
    return {"sent": True}


@router.post("/organization-settings/email/confirm")
async def confirm_change(payload: Confirm, p: Admin, db: DB, request: Request, limiter: Limits):
    verify(p)
    address = str(payload.email).lower()
    await check_limit(limiter, p.user, "verify", 5, 300)
    await lock_organization(db, p.organization_id)
    user = await db.get(User, p.user.id, with_for_update=True, populate_existing=True)
    value = email_mfa.digest(challenge(user, address), user, payload.code)
    try:
        accepted = await get_redis().eval(
            """if redis.call('GET',KEYS[1]) ~= ARGV[1] then return 0 end
            return redis.call('DEL',KEYS[1])""",
            1,
            "admin-change:" + user.id,
            value,
        )
    except RedisError as exc:
        raise email_mfa.unavailable() from exc
    if not accepted:
        raise api_error(422, "MFA_CODE_INVALID", "Incorrect or expired code")
    user.email = address
    await end_all_sessions(db, user)
    add_audit_log(
        db,
        request=request,
        action="account.email_changed",
        object_type="user",
        organization_id=p.organization_id,
        actor_id=user.id,
        object_id=user.id,
    )
    try:
        await db.commit()
    except IntegrityError as exc:
        await db.rollback()
        raise api_error(409, "USER_EXISTS", "Address in use") from exc
    return {"changed": True}

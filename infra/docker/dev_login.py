"""DEV Compose entry point. Not included in the API image or the production app."""

import asyncio
import hmac
import os
from typing import Annotated, Literal
from urllib.parse import urlsplit

from fastapi import Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth_api import login
from app.db import SessionFactory, get_db
from app.main import app, settings
from app.models import Organization, Role, User
from app.rate_limit import RateLimiter, get_rate_limiter
from app.schemas import LoginRequest, TokenResponse
from app.schemas_accounts import MfaChallengeResponse
from app.security import hash_password

KEY = os.environ.get("DEV_QUICK_LOGIN_KEY", "")
if not (
    settings.is_development
    and settings.jwt_issuer == "kazutb-dev"
    and settings.refresh_cookie_name == "kazutb_dev_refresh"
    and urlsplit(settings.database_url).hostname == "mysql"
    and urlsplit(settings.database_url).path == "/proctoring_dev"
    and len(KEY) == 64
):
    raise RuntimeError("Quick sign-in requires the isolated DEV environment")

NAMES = {
    "STUDENT": "DEV Студент",
    "TEACHER": "DEV Преподаватель",
    "PROCTOR": "DEV Проктор",
    "ADMINISTRATOR": "DEV Администратор",
}


class QuickLogin(BaseModel):
    model_config = ConfigDict(extra="forbid")
    role: Literal["STUDENT", "TEACHER", "PROCTOR", "ADMINISTRATOR"]


def credentials(role: str) -> LoginRequest:
    return LoginRequest(
        organization_slug="university",
        email=f"quick-{role.lower()}@dev.example.edu",
        password=hmac.digest(bytes.fromhex(KEY), role.encode(), "sha256").hex(),
    )


async def seed() -> None:
    async with SessionFactory() as db:
        org = (
            await db.scalars(select(Organization).where(Organization.slug == "university"))
        ).one()
        for code, name in NAMES.items():
            data = credentials(code)
            if await db.scalar(
                select(User.id).where(User.organization_id == org.id, User.email == data.email)
            ):
                continue
            role = (
                await db.scalars(
                    select(Role).where(Role.organization_id == org.id, Role.code == code)
                )
            ).one()
            db.add(
                User(
                    organization_id=org.id,
                    email=data.email,
                    full_name=name,
                    password_hash=hash_password(data.password),
                    roles=[role],
                )
            )
        await db.commit()


@app.post(f"{settings.api_prefix}/auth/dev-login", include_in_schema=False)
async def dev_login(
    body: QuickLogin,
    request: Request,
    response: Response,
    db: Annotated[AsyncSession, Depends(get_db)],
    limiter: Annotated[RateLimiter, Depends(get_rate_limiter)],
) -> TokenResponse | MfaChallengeResponse:
    host = request.headers.get("host", "")
    origin = request.headers.get("origin")
    lan = os.getenv("DEV_LAN_ORIGIN")
    allowed = (
        lan == "https://192.0.2.26:18090"
        and origin == lan
        and host == urlsplit(lan).netloc
        and request.url.scheme == "https"
        if lan
        else request.url.hostname in {"localhost", "127.0.0.1", "::1"}
        and origin == f"http://{host}"
    )
    if not allowed or request.headers.get("sec-fetch-site", "same-origin") != "same-origin":
        raise HTTPException(403, "DEV origin not allowed")
    data = credentials(body.role)
    user = await db.scalar(
        select(User)
        .join(Organization, Organization.id == User.organization_id)
        .where(Organization.slug == data.organization_slug, User.email == data.email)
    )
    if user is None or {role.code for role in user.roles} != {body.role}:
        raise HTTPException(403, "DEV account unavailable")
    return await login(data, request, response, db, limiter)


if __name__ == "__main__":
    asyncio.run(seed())

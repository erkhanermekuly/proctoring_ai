"""HTTP-интерфейс интеграции с LMS (MOOC). Логика и формат подписи — app/lms_service.py.

Подписанные запросы LMS (заголовки X-LMS-*), без пользователя и MFA:

* ``GET  /integrations/lms/ping`` — проверка ключа и подписи;
* ``PUT  /integrations/lms/exams/{external_id}`` — тест LMS → опубликованный экзамен (версии);
* ``POST /integrations/lms/launches`` — одноразовая ссылка запуска для студента;
* ``GET  /integrations/lms/results?after=<id>`` — события итогов попыток (pull, курсор ``id``).

Браузер студента: ``POST /auth/lms/launch {token}`` — токен ссылки → обычная сессия (как вход).

Администратор (``integrations.manage``) выдаёт ключи: ``GET/POST /integrations/lms/clients``,
``PATCH /integrations/lms/clients/{id}`` (в т. ч. деактивация), ``POST …/{id}/rotate-secret``.
"""

import hashlib
from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.accounts import start_session
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.lms_models import LmsClient, LmsResultEvent
from app.lms_service import (
    LmsExamIn,
    LmsExamOut,
    LmsLaunchIn,
    LmsLaunchOut,
    authenticate_client,
    create_client,
    create_launch,
    normalized_origins,
    redeem_launch,
    rotate_client_secret,
    update_client,
    upsert_exam,
)
from app.models import Organization
from app.rate_limit import RateLimiter, get_rate_limiter, rate_limited_error
from app.schemas import TokenResponse, validate_public_endpoint

router = APIRouter(tags=["lms"])
LAUNCH_IP_FAILURES_PER_MINUTE = 30


async def lms_client(request: Request, db: AsyncSession = Depends(get_db)) -> LmsClient:
    path = request.url.path
    if request.url.query:
        path = f"{path}?{request.url.query}"
    return await authenticate_client(
        db,
        method=request.method,
        path=path,
        headers={key.lower(): value for key, value in request.headers.items()},
        body=await request.body(),
    )


class LmsPingOut(BaseModel):
    ok: bool = True
    client: str
    organization: str


@router.get("/integrations/lms/ping", response_model=LmsPingOut)
async def ping(
    client: LmsClient = Depends(lms_client), db: AsyncSession = Depends(get_db)
) -> LmsPingOut:
    slug = await db.scalar(
        select(Organization.slug).where(Organization.id == client.organization_id)
    )
    name = client.name
    await db.commit()
    return LmsPingOut(client=name, organization=slug or "")


@router.put("/integrations/lms/exams/{external_id}", response_model=LmsExamOut)
async def put_exam(
    external_id: str,
    payload: LmsExamIn,
    request: Request,
    client: LmsClient = Depends(lms_client),
    db: AsyncSession = Depends(get_db),
) -> LmsExamOut:
    return await upsert_exam(db, client, external_id[:255], payload, request)


@router.post("/integrations/lms/launches", response_model=LmsLaunchOut, status_code=201)
async def post_launch(
    payload: LmsLaunchIn,
    request: Request,
    client: LmsClient = Depends(lms_client),
    db: AsyncSession = Depends(get_db),
) -> LmsLaunchOut:
    return await create_launch(db, client, payload, base_url=str(request.base_url), request=request)


class LmsResultItem(BaseModel):
    id: int
    event_id: str
    payload: dict


class LmsResultsOut(BaseModel):
    items: list[LmsResultItem]
    next_after: int


@router.get("/integrations/lms/results", response_model=LmsResultsOut)
async def results_feed(
    after: int = Query(default=0, ge=0),
    limit: int = Query(default=100, ge=1, le=500),
    client: LmsClient = Depends(lms_client),
    db: AsyncSession = Depends(get_db),
) -> LmsResultsOut:
    events = list(
        await db.scalars(
            select(LmsResultEvent)
            .where(LmsResultEvent.client_id == client.id, LmsResultEvent.id > after)
            .order_by(LmsResultEvent.id)
            .limit(limit)
        )
    )
    items = [LmsResultItem(id=e.id, event_id=e.event_id, payload=e.payload_json) for e in events]
    await db.commit()
    return LmsResultsOut(items=items, next_after=items[-1].id if items else after)


class LmsLaunchRedeemIn(BaseModel):
    token: str = Field(min_length=20, max_length=200)


class LmsLaunchTokenResponse(TokenResponse):
    """Сессия как после входа плюс куда вести студента: назначение и адрес возврата в LMS."""

    assignment_id: str
    return_url: str | None = None


@router.post("/auth/lms/launch", response_model=LmsLaunchTokenResponse)
async def redeem(
    payload: LmsLaunchRedeemIn,
    request: Request,
    response: Response,
    db: AsyncSession = Depends(get_db),
    limiter: RateLimiter = Depends(get_rate_limiter),
) -> LmsLaunchTokenResponse:
    ip = request.client.host if request.client else "unknown"
    key = "lms-launch:ip:" + hashlib.sha256(ip.encode()).hexdigest()
    # Считаются только неверные токены (как у входа): класс за одним NAT-адресом запускает
    # экзамены без 429, а перебор токенов (256 бит) ограничен.
    limited = await limiter.peek(key, LAUNCH_IP_FAILURES_PER_MINUTE)
    if limited.limited:
        raise rate_limited_error(limited.retry_after)
    try:
        launch, user = await redeem_launch(db, payload.token)
    except HTTPException:
        await limiter.consume(key, LAUNCH_IP_FAILURES_PER_MINUTE, 60)
        raise
    assignment_id, return_url = launch.assignment_id, launch.return_url
    tokens = await start_session(
        db,
        response,
        user,
        request,
        action="auth.lms_launch",
        audit_values={"assignment_id": assignment_id},
    )
    return LmsLaunchTokenResponse(
        **tokens.model_dump(), assignment_id=assignment_id, return_url=return_url
    )


# ---------------------------------------------------------------- ключи API (администратор)

MANAGE = "integrations.manage"


class LmsClientOut(BaseModel):
    id: str
    name: str
    client_key: str
    callback_url: str | None
    return_origins: list[str]
    is_active: bool
    created_at: datetime
    last_used_at: datetime | None


class LmsClientSecretOut(BaseModel):
    """Секрет показывается один раз — при выдаче ключа и при смене секрета."""

    client: LmsClientOut
    secret: str


def check_callback(value: str | None) -> str | None:
    if value is None or not value.strip():
        return None
    return validate_public_endpoint(value, allowed_schemes={"https", "http"})


def check_origins(values: list[str] | None) -> list[str] | None:
    return None if values is None else normalized_origins(values)


class LmsClientCreateIn(BaseModel):
    name: str = Field(min_length=2, max_length=255)
    callback_url: str | None = Field(default=None, max_length=1000)
    return_origins: list[str] = Field(default_factory=list, max_length=20)

    @field_validator("callback_url")
    @classmethod
    def _callback(cls, value: str | None) -> str | None:
        return check_callback(value)

    @field_validator("return_origins")
    @classmethod
    def _origins(cls, value: list[str] | None) -> list[str] | None:
        return check_origins(value)


class LmsClientUpdateIn(BaseModel):
    name: str | None = Field(default=None, min_length=2, max_length=255)
    callback_url: str | None = Field(default=None, max_length=1000)
    return_origins: list[str] | None = Field(default=None, max_length=20)
    is_active: bool | None = None

    @field_validator("callback_url")
    @classmethod
    def _callback(cls, value: str | None) -> str | None:
        return check_callback(value)

    @field_validator("return_origins")
    @classmethod
    def _origins(cls, value: list[str] | None) -> list[str] | None:
        return check_origins(value)


def client_out(client: LmsClient) -> LmsClientOut:
    return LmsClientOut(
        id=client.id,
        name=client.name,
        client_key=client.client_key,
        callback_url=client.callback_url,
        return_origins=list(client.return_origins_json or []),
        is_active=client.is_active,
        created_at=client.created_at,
        last_used_at=client.last_used_at,
    )


async def client_in_scope(db: AsyncSession, principal: Principal, client_id: str) -> LmsClient:
    client = await db.get(LmsClient, client_id)
    if client is None or client.organization_id != principal.organization_id:
        raise api_error(404, "LMS_CLIENT_NOT_FOUND", "LMS client not found")
    return client


@router.get("/integrations/lms/clients", response_model=list[LmsClientOut])
async def list_clients(
    principal: Principal = Depends(require_permission(MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> list[LmsClientOut]:
    clients = await db.scalars(
        select(LmsClient)
        .where(LmsClient.organization_id == principal.organization_id)
        .order_by(LmsClient.created_at)
    )
    return [client_out(item) for item in clients]


@router.post("/integrations/lms/clients", response_model=LmsClientSecretOut, status_code=201)
async def issue_client(
    payload: LmsClientCreateIn,
    request: Request,
    principal: Principal = Depends(require_permission(MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> LmsClientSecretOut:
    client, secret = await create_client(
        db,
        organization_id=principal.organization_id,
        name=payload.name,
        callback_url=payload.callback_url,
        return_origins=payload.return_origins,
        actor_id=principal.user.id,
        request=request,
    )
    result = LmsClientSecretOut(client=client_out(client), secret=secret)
    await db.commit()
    return result


@router.patch("/integrations/lms/clients/{client_id}", response_model=LmsClientOut)
async def change_client(
    client_id: str,
    payload: LmsClientUpdateIn,
    request: Request,
    principal: Principal = Depends(require_permission(MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> LmsClientOut:
    client = await client_in_scope(db, principal, client_id)
    update_client(
        db,
        client,
        payload.model_dump(exclude_unset=True),
        actor_id=principal.user.id,
        request=request,
    )
    result = client_out(client)
    await db.commit()
    return result


@router.post(
    "/integrations/lms/clients/{client_id}/rotate-secret", response_model=LmsClientSecretOut
)
async def rotate_secret(
    client_id: str,
    request: Request,
    principal: Principal = Depends(require_permission(MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> LmsClientSecretOut:
    client = await client_in_scope(db, principal, client_id)
    secret = await rotate_client_secret(db, client, actor_id=principal.user.id, request=request)
    result = LmsClientSecretOut(client=client_out(client), secret=secret)
    await db.commit()
    return result

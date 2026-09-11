"""Интеграции (ТЗ §18–§19): подключения, Platonus/LDAP sync, LDAP login, SSO OIDC/SAML, LTI 1.3."""

from __future__ import annotations

from typing import Any
from urllib.parse import urlencode

from fastapi import APIRouter, Depends, Form, Header, Query, Request
from fastapi.responses import RedirectResponse, Response
from sqlalchemy.ext.asyncio import AsyncSession

from ...core.config import settings
from ...core.db import get_db
from ...core.errors import AppError
from ...core.middleware import client_ip
from ...core.ratelimit import check_rate_limit
from ...core.rbac import Perm
from ...schemas.auth import TokenPair
from ...schemas.common import OkResponse, Page
from ...schemas.integrations import (
    ConnectionCreate,
    ConnectionOut,
    ConnectionTestOut,
    ConnectionUpdate,
    LdapLoginIn,
    LdapSyncIn,
    PlatonusSyncIn,
    SsoExchangeIn,
    SsoStartOut,
)
from ...schemas.monitoring import SyncJobOut
from ...services import integrations as svc
from ..deps import CurrentUser, require

router = APIRouter(prefix="/integrations", tags=["integrations"])


def _base(request: Request) -> str:
    return str(request.base_url)


def _frontend_callback(**params: Any) -> str:
    return f"{settings.frontend_url.rstrip('/')}/auth/sso/callback?{urlencode({k: v for k, v in params.items() if v})}"


# ------------------------------------------------------------------ connections
@router.get("/connections", response_model=list[ConnectionOut])
async def list_connections(provider: str | None = None, user: CurrentUser = Depends(require(Perm.INTEGRATIONS_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> list[ConnectionOut]:
    return [ConnectionOut(**svc.connection_out(c)) for c in await svc.list_connections(db, user, provider=provider)]


@router.post("/connections", response_model=ConnectionOut, status_code=201)
async def create_connection(body: ConnectionCreate, user: CurrentUser = Depends(require(Perm.INTEGRATIONS_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> ConnectionOut:
    await check_rate_limit("admin", user.id)
    return ConnectionOut(**svc.connection_out(await svc.create_connection(db, user, body)))


@router.get("/connections/{connection_id}", response_model=ConnectionOut)
async def get_connection(connection_id: str, user: CurrentUser = Depends(require(Perm.INTEGRATIONS_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> ConnectionOut:
    return ConnectionOut(**svc.connection_out(await svc.get_connection(db, user.organization_id, connection_id)))


@router.patch("/connections/{connection_id}", response_model=ConnectionOut)
async def update_connection(connection_id: str, body: ConnectionUpdate, user: CurrentUser = Depends(require(Perm.INTEGRATIONS_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> ConnectionOut:
    return ConnectionOut(**svc.connection_out(await svc.update_connection(db, user, connection_id, body)))


@router.delete("/connections/{connection_id}", response_model=OkResponse)
async def delete_connection(connection_id: str, user: CurrentUser = Depends(require(Perm.INTEGRATIONS_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> OkResponse:
    await svc.delete_connection(db, user, connection_id)
    return OkResponse(message="Подключение удалено")


@router.post("/connections/{connection_id}/test", response_model=ConnectionTestOut)
async def test_connection(connection_id: str, user: CurrentUser = Depends(require(Perm.INTEGRATIONS_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> ConnectionTestOut:
    await check_rate_limit("admin", user.id)
    return ConnectionTestOut(**await svc.test_connection(db, user, connection_id))


# ------------------------------------------------------------------ sync
@router.post("/platonus/sync", response_model=SyncJobOut)
async def platonus_sync(body: PlatonusSyncIn, idempotency_key: str | None = Header(None, alias="Idempotency-Key"), user: CurrentUser = Depends(require(Perm.INTEGRATIONS_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> SyncJobOut:
    await check_rate_limit("admin", user.id)
    job, _ = await svc.start_platonus_sync(db, user, body, idempotency_key=idempotency_key)
    return SyncJobOut.model_validate(job)


@router.post("/ldap/sync", response_model=SyncJobOut)
async def ldap_sync(body: LdapSyncIn | None = None, idempotency_key: str | None = Header(None, alias="Idempotency-Key"), user: CurrentUser = Depends(require(Perm.INTEGRATIONS_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> SyncJobOut:
    await check_rate_limit("admin", user.id)
    body = body or LdapSyncIn()
    job, _ = await svc.start_ldap_sync(db, user, connection_id=body.connection_id, query=body.query, idempotency_key=idempotency_key)
    return SyncJobOut.model_validate(job)


@router.get("/sync-jobs", response_model=Page[SyncJobOut])
async def list_jobs(connection_id: str | None = None, status: str | None = None, page: int = Query(1, ge=1), page_size: int = Query(50, ge=1, le=500), user: CurrentUser = Depends(require(Perm.INTEGRATIONS_MANAGE, Perm.MONITORING_READ, any_of=True)), db: AsyncSession = Depends(get_db, scope="function")) -> Page[SyncJobOut]:
    rows, total = await svc.list_jobs(db, user, connection_id=connection_id, status=status, page=page, page_size=page_size)
    return Page(items=[SyncJobOut.model_validate(j) for j in rows], total=total, page=page, page_size=page_size)


@router.get("/sync-jobs/{job_id}", response_model=SyncJobOut)
async def get_job(job_id: str, user: CurrentUser = Depends(require(Perm.INTEGRATIONS_MANAGE, Perm.MONITORING_READ, any_of=True)), db: AsyncSession = Depends(get_db, scope="function")) -> SyncJobOut:
    return SyncJobOut.model_validate(await svc.get_job(db, user, job_id))


# ------------------------------------------------------------------ LDAP login (публичный, rate limit auth)
@router.post("/ldap/login", response_model=TokenPair)
async def ldap_login(body: LdapLoginIn, request: Request, db: AsyncSession = Depends(get_db, scope="function")) -> TokenPair:
    ip = client_ip(request)
    await check_rate_limit("auth", ip or "anonymous")
    return TokenPair(**await svc.ldap_login(db, body, ip=ip, user_agent=request.headers.get("user-agent")))


# ------------------------------------------------------------------ SSO OIDC
@router.get("/sso/oidc/start", response_model=SsoStartOut)
async def oidc_start(request: Request, connection_id: str | None = None, organization: str | None = None, redirect: bool = False, db: AsyncSession = Depends(get_db, scope="function")):  # noqa: ANN201
    await check_rate_limit("auth", client_ip(request) or "anonymous")
    data = await svc.oidc_start(db, connection_id=connection_id, organization_slug=organization, request_base=_base(request))
    if redirect:
        return RedirectResponse(data["authorization_url"], status_code=302)
    return SsoStartOut(**data)


@router.get("/sso/oidc/callback")
async def oidc_callback(request: Request, code: str | None = None, state: str | None = None, error: str | None = None, db: AsyncSession = Depends(get_db, scope="function")) -> RedirectResponse:
    if error or not code or not state:
        return RedirectResponse(_frontend_callback(error=error or "missing_code"), status_code=302)
    try:
        exchange_code = await svc.oidc_callback(db, code=code, state=state, ip=client_ip(request), user_agent=request.headers.get("user-agent"))
    except AppError as exc:
        return RedirectResponse(_frontend_callback(error=exc.code), status_code=302)
    return RedirectResponse(_frontend_callback(code=exchange_code), status_code=302)


@router.post("/sso/exchange", response_model=TokenPair)
async def sso_exchange(body: SsoExchangeIn, request: Request, db: AsyncSession = Depends(get_db, scope="function")) -> TokenPair:
    ip = client_ip(request)
    await check_rate_limit("auth", ip or "anonymous")
    tokens = await svc.exchange(db, body.code, ip=ip, user_agent=request.headers.get("user-agent"))
    return TokenPair(**{k: v for k, v in tokens.items() if k in TokenPair.model_fields})


# ------------------------------------------------------------------ SSO SAML
@router.get("/sso/saml/metadata")
async def saml_metadata(connection_id: str | None = None, organization: str | None = None, db: AsyncSession = Depends(get_db, scope="function")) -> Response:
    xml = await svc.saml_metadata(db, connection_id=connection_id, organization_slug=organization)
    return Response(content=xml, media_type="application/xml")


@router.get("/sso/saml/start", response_model=SsoStartOut)
async def saml_start(request: Request, connection_id: str | None = None, organization: str | None = None, redirect: bool = False, db: AsyncSession = Depends(get_db, scope="function")):  # noqa: ANN201
    await check_rate_limit("auth", client_ip(request) or "anonymous")
    data = await svc.saml_start(db, connection_id=connection_id, organization_slug=organization, request_base=_base(request))
    if redirect:
        return RedirectResponse(data["authorization_url"], status_code=302)
    return SsoStartOut(**data)


@router.post("/sso/saml/acs")
async def saml_acs(request: Request, SAMLResponse: str = Form(...), RelayState: str | None = Form(None), db: AsyncSession = Depends(get_db, scope="function")) -> RedirectResponse:  # noqa: N803
    try:
        code = await svc.saml_acs(db, saml_response=SAMLResponse, relay_state=RelayState, ip=client_ip(request), user_agent=request.headers.get("user-agent"), request_base=_base(request))
    except AppError as exc:
        if exc.status_code == 501:
            raise
        return RedirectResponse(_frontend_callback(error=exc.code), status_code=302)
    return RedirectResponse(_frontend_callback(code=code), status_code=302)


# ------------------------------------------------------------------ LTI 1.3
@router.get("/lti/jwks")
async def lti_jwks(connection_id: str | None = None, organization: str | None = None, db: AsyncSession = Depends(get_db, scope="function")) -> dict[str, Any]:
    return await svc.lti_jwks(db, connection_id=connection_id, organization_slug=organization)


async def _lti_params(request: Request) -> dict[str, Any]:
    params: dict[str, Any] = dict(request.query_params)
    if request.method == "POST":
        form = await request.form()
        params.update({k: str(v) for k, v in form.items()})
    return params


async def _lti_login(request: Request, organization: str | None, db: AsyncSession) -> RedirectResponse:
    """OIDC login initiation от платформы LMS (iss, login_hint, target_link_uri, client_id, lti_message_hint)."""
    await check_rate_limit("auth", client_ip(request) or "anonymous")
    url = await svc.lti_login(db, await _lti_params(request), organization_slug=organization)
    return RedirectResponse(url, status_code=302)


@router.get("/lti/login")
async def lti_login_get(request: Request, organization: str | None = None, db: AsyncSession = Depends(get_db, scope="function")) -> RedirectResponse:
    return await _lti_login(request, organization, db)


@router.post("/lti/login")
async def lti_login_post(request: Request, organization: str | None = None, db: AsyncSession = Depends(get_db, scope="function")) -> RedirectResponse:
    return await _lti_login(request, organization, db)


@router.post("/lti/launch")
async def lti_launch(request: Request, id_token: str = Form(...), state: str = Form(...), db: AsyncSession = Depends(get_db, scope="function")) -> RedirectResponse:
    try:
        code, extra = await svc.lti_launch(db, id_token=id_token, state=state, ip=client_ip(request), user_agent=request.headers.get("user-agent"))
    except AppError as exc:
        return RedirectResponse(_frontend_callback(error=exc.code), status_code=302)
    return RedirectResponse(_frontend_callback(code=code, exam_id=extra.get("exam_id")), status_code=302)

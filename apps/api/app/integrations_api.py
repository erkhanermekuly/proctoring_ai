"""Подключения к внешним системам через provider layer и идемпотентный приём данных.

Платформа сама не забирает данные из Platonus/LMS: коннектор университета (скрипт, ETL,
плагин) отправляет сущности в ``POST /integrations/platonus/sync`` с ключом идемпотентности;
пользователей можно также импортировать из CSV (``POST /admin/users/import``). История
приёма — ``GET /integrations/{id}/sync-jobs``.
"""

import asyncio
import hashlib
import ipaddress
import json
from typing import Any
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, Query, Request, status
from sqlalchemy import select, tuple_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.config import get_settings
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.integration_secrets import encrypt_secret
from app.models import ExternalEntity, IntegrationConnection, IntegrationSyncJob, SyncJobStatus
from app.schemas import (
    IntegrationConnectionCreate,
    IntegrationConnectionResponse,
    IntegrationSyncRequest,
    IntegrationSyncResponse,
    classify_ip_address,
)
from app.schemas_accounts import IntegrationSyncJobResponse
from app.timeutils import utc_now

router = APIRouter(prefix="/integrations", tags=["integrations"])
SENSITIVE_KEY_MARKERS = ("secret", "password", "passwd", "token", "key", "credential")
MASK = "***"


def is_sensitive_key(key: str) -> bool:
    return any(marker in key.lower() for marker in SENSITIVE_KEY_MARKERS)


def mask_sensitive(config: Any) -> Any:
    """Ключи вроде client_secret/bind_password не покидают сервер даже для администратора.

    Рекурсивно по словарям и спискам: ``{"servers": [{"bind_password": …}]}`` тоже маскируется.
    """
    if isinstance(config, dict):
        return {
            key: MASK if is_sensitive_key(str(key)) else mask_sensitive(value)
            for key, value in config.items()
        }
    if isinstance(config, list):
        return [mask_sensitive(item) for item in config]
    return config


IPAddress = ipaddress.IPv4Address | ipaddress.IPv6Address


async def ensure_endpoint_allowed_at_connect(endpoint: str) -> list[IPAddress]:
    """Повторная SSRF-проверка перед подключением адаптера: имя резолвится сейчас, и каждый
    полученный адрес проверяется теми же правилами, что при сохранении (DNS rebinding).
    Адаптеры provider layer обязаны вызывать её перед каждым исходящим соединением и
    подключаться к одному из возвращённых адресов (``pinned_target``), а не резолвить имя
    повторно: иначе между проверкой и соединением DNS может вернуть внутренний адрес."""
    host = urlsplit(endpoint).hostname or ""
    allow_private = get_settings().integration_allow_private_networks
    try:
        addresses = {ipaddress.ip_address(host)}
    except ValueError:
        infos = await asyncio.get_running_loop().getaddrinfo(host, None)
        addresses = {ipaddress.ip_address(info[4][0]) for info in infos}
    if not addresses:
        raise api_error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "INTEGRATION_ENDPOINT_FORBIDDEN",
            "The endpoint host does not resolve",
        )
    for address in addresses:
        kind = classify_ip_address(address)
        if kind == "blocked" or (kind == "private" and not allow_private):
            raise api_error(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                "INTEGRATION_ENDPOINT_FORBIDDEN",
                "The endpoint resolves to a forbidden address",
            )
    return sorted(addresses, key=lambda item: (item.version, int(item)))


def pinned_target(endpoint: str, address: IPAddress) -> tuple[str, dict[str, str], dict[str, str]]:
    """URL с проверенным IP вместо имени, заголовок Host и SNI для TLS.

    Сертификат по-прежнему проверяется по исходному имени (``sni_hostname`` у httpcore —
    имя для SNI и проверки сертификата), а соединение идёт ровно на проверенный адрес."""
    parts = urlsplit(endpoint)
    host = parts.hostname or ""
    try:
        ipaddress.ip_address(host)
    except ValueError:
        pass
    else:
        return endpoint, {}, {}
    literal = f"[{address}]" if address.version == 6 else str(address)
    netloc = f"{literal}:{parts.port}" if parts.port else literal
    target = parts._replace(netloc=netloc).geturl()
    host_header = f"{host}:{parts.port}" if parts.port else host
    return target, {"Host": host_header}, {"sni_hostname": host}


def connection_response(item: IntegrationConnection) -> IntegrationConnectionResponse:
    return IntegrationConnectionResponse(
        id=item.id,
        provider=item.provider,
        name=item.name,
        endpoint=item.endpoint,
        config=mask_sensitive(item.config_json or {}),
        has_secret=item.encrypted_secret is not None,
        is_active=item.is_active,
        created_at=item.created_at,
    )


@router.get("", response_model=list[IntegrationConnectionResponse])
async def list_connections(
    principal: Principal = Depends(require_permission("integrations.manage")),
    db: AsyncSession = Depends(get_db),
) -> list[IntegrationConnectionResponse]:
    items = list(
        await db.scalars(
            select(IntegrationConnection)
            .where(IntegrationConnection.organization_id == principal.organization_id)
            .order_by(IntegrationConnection.created_at.desc())
        )
    )
    return [connection_response(item) for item in items]


@router.post("", response_model=IntegrationConnectionResponse, status_code=status.HTTP_201_CREATED)
async def create_connection(
    payload: IntegrationConnectionCreate,
    request: Request,
    principal: Principal = Depends(require_permission("integrations.manage")),
    db: AsyncSession = Depends(get_db),
) -> IntegrationConnectionResponse:
    organization_id, user_id = principal.organization_id, principal.user.id
    item = IntegrationConnection(
        organization_id=organization_id,
        provider=payload.provider,
        name=payload.name.strip(),
        endpoint=payload.endpoint.strip(),
        config_json=payload.config,
        encrypted_secret=encrypt_secret(payload.secret),
        created_by=user_id,
    )
    db.add(item)
    try:
        await db.flush()
    except IntegrityError as exc:
        await db.rollback()
        raise api_error(
            status.HTTP_409_CONFLICT, "INTEGRATION_EXISTS", "Connection already exists"
        ) from exc
    add_audit_log(
        db,
        request=request,
        action="integration.created",
        object_type="integration_connection",
        object_id=item.id,
        organization_id=organization_id,
        actor_id=user_id,
        new_values={
            "provider": item.provider,
            "name": item.name,
            "has_secret": bool(payload.secret),
        },
    )
    await db.commit()
    await db.refresh(item)
    return connection_response(item)


@router.get("/{connection_id}/sync-jobs", response_model=list[IntegrationSyncJobResponse])
async def list_sync_jobs(
    connection_id: str,
    limit: int = Query(default=20, ge=1, le=100),
    principal: Principal = Depends(require_permission("integrations.manage")),
    db: AsyncSession = Depends(get_db),
) -> list[IntegrationSyncJobResponse]:
    """Последние задания приёма данных: видно, приходят ли данные от коннектора."""
    jobs = await db.scalars(
        select(IntegrationSyncJob)
        .where(
            IntegrationSyncJob.connection_id == connection_id,
            IntegrationSyncJob.organization_id == principal.organization_id,
        )
        .order_by(IntegrationSyncJob.started_at.desc(), IntegrationSyncJob.id.desc())
        .limit(limit)
    )
    return [
        IntegrationSyncJobResponse(
            id=job.id,
            status=job.status,
            direction=job.direction,
            idempotency_key=job.idempotency_key,
            counts={key: int(value) for key, value in (job.counts_json or {}).items()},
            error_code=job.error_code,
            started_at=job.started_at,
            finished_at=job.finished_at,
        )
        for job in jobs
    ]


def checksum_of(payload: dict[str, Any]) -> str:
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode()).hexdigest()


def job_response(job: IntegrationSyncJob) -> IntegrationSyncResponse:
    return IntegrationSyncResponse(job_id=job.id, status=job.status, **job.counts_json)


@router.post("/platonus/sync", response_model=IntegrationSyncResponse)
async def sync_platonus(
    payload: IntegrationSyncRequest,
    request: Request,
    principal: Principal = Depends(require_permission("integrations.manage")),
    db: AsyncSession = Depends(get_db),
) -> IntegrationSyncResponse:
    """Приём сущностей Platonus от коннектора университета (push, идемпотентно по ключу)."""
    organization_id, user_id = principal.organization_id, principal.user.id
    connection = await db.scalar(
        select(IntegrationConnection).where(
            IntegrationConnection.id == payload.connection_id,
            IntegrationConnection.organization_id == organization_id,
            IntegrationConnection.provider == "PLATONUS",
            IntegrationConnection.is_active.is_(True),
        )
    )
    if connection is None:
        raise api_error(
            status.HTTP_404_NOT_FOUND,
            "INTEGRATION_NOT_FOUND",
            "Active Platonus connection not found",
        )
    # После db.rollback() ORM-объекты истекают (MissingGreenlet в async) — id копируются.
    connection_id = connection.id
    existing_job = await db.scalar(
        select(IntegrationSyncJob).where(
            IntegrationSyncJob.connection_id == connection_id,
            IntegrationSyncJob.idempotency_key == payload.idempotency_key,
        )
    )
    if existing_job is not None:
        return job_response(existing_job)
    seen: set[tuple[str, str]] = set()
    for entity in payload.entities:
        key = (entity.entity_type, entity.external_id)
        if key in seen:
            raise api_error(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                "SYNC_DUPLICATE_ENTITY",
                "Duplicate external entity in batch",
            )
        seen.add(key)
    job = IntegrationSyncJob(
        organization_id=organization_id,
        connection_id=connection_id,
        idempotency_key=payload.idempotency_key,
        counts_json={"created": 0, "updated": 0, "unchanged": 0},
    )
    db.add(job)
    try:
        await db.flush()
    except IntegrityError as exc:
        # Параллельный запуск с тем же ключом: отдаём уже созданное задание.
        await db.rollback()
        duplicate = await db.scalar(
            select(IntegrationSyncJob).where(
                IntegrationSyncJob.connection_id == connection_id,
                IntegrationSyncJob.idempotency_key == payload.idempotency_key,
            )
        )
        if duplicate is None:
            raise api_error(
                status.HTTP_409_CONFLICT, "SYNC_CONFLICT", "Sync job conflict, retry"
            ) from exc
        return job_response(duplicate)
    # Один запрос на всю пачку вместо SELECT на каждую сущность.
    stored_entities = {
        (item.entity_type, item.external_id): item
        for item in await db.scalars(
            select(ExternalEntity).where(
                ExternalEntity.connection_id == connection_id,
                tuple_(ExternalEntity.entity_type, ExternalEntity.external_id).in_(list(seen)),
            )
        )
    }
    counts = {"created": 0, "updated": 0, "unchanged": 0}
    for entity in payload.entities:
        checksum = checksum_of(entity.payload)
        stored = stored_entities.get((entity.entity_type, entity.external_id))
        if stored is None:
            db.add(
                ExternalEntity(
                    organization_id=organization_id,
                    connection_id=connection_id,
                    entity_type=entity.entity_type,
                    external_id=entity.external_id,
                    payload_json=entity.payload,
                    checksum=checksum,
                )
            )
            counts["created"] += 1
        elif stored.checksum == checksum:
            counts["unchanged"] += 1
        else:
            stored.payload_json = entity.payload
            stored.checksum = checksum
            stored.synced_at = utc_now()
            counts["updated"] += 1
    job.status = SyncJobStatus.COMPLETED
    job.counts_json = counts
    job.finished_at = utc_now()
    job_id = job.id
    add_audit_log(
        db,
        request=request,
        action="integration.platonus_synced",
        object_type="integration_sync_job",
        object_id=job_id,
        organization_id=organization_id,
        actor_id=user_id,
        new_values=counts,
    )
    try:
        await db.commit()
    except IntegrityError as exc:
        await db.rollback()
        raise api_error(
            status.HTTP_409_CONFLICT, "SYNC_CONFLICT", "Concurrent sync modified entities"
        ) from exc
    return IntegrationSyncResponse(job_id=job_id, status=SyncJobStatus.COMPLETED, **counts)

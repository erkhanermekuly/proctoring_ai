"""AI-модели, версии, профили чувствительности, каталог сигналов (ТЗ §10, §15, §32)."""

from __future__ import annotations

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from ...core.db import get_db
from ...core.ratelimit import check_rate_limit
from ...core.rbac import Perm
from ...core.time import epoch
from ...schemas.ai import (
    AICatalog,
    AIModelOut,
    AIModelUpdate,
    AIModelVersionCreate,
    AIModelVersionOut,
    AIProfileCreate,
    AIProfileOut,
    AIProfilePreviewIn,
    AIProfileUpdate,
)
from ...schemas.risk import RiskPreviewOut
from ...services import ai_profiles as svc
from ..deps import CurrentUser, require

router = APIRouter(prefix="/ai", tags=["ai"])


async def _profile_out(db: AsyncSession, user: CurrentUser, p) -> AIProfileOut:  # noqa: ANN001
    return AIProfileOut(**svc.profile_out(p, await svc.org_default_id(db, user.organization_id)))


# ------------------------------------------------------------------ models
@router.get("/models", response_model=list[AIModelOut])
async def list_models(user: CurrentUser = Depends(require(Perm.AI_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> list[AIModelOut]:  # noqa: ARG001
    return [AIModelOut(**svc.model_out(m)) for m in await svc.list_models(db)]


@router.get("/models/active", response_model=dict[str, str])
async def active_versions(user: CurrentUser = Depends(require(Perm.AI_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> dict[str, str]:  # noqa: ARG001
    """Активные версии моделей — фиксируются клиентом при старте сессии (ТЗ §22)."""
    return await svc.active_versions(db)


@router.get("/models/{model_id}", response_model=AIModelOut)
async def get_model(model_id: str, user: CurrentUser = Depends(require(Perm.AI_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> AIModelOut:  # noqa: ARG001
    return AIModelOut(**svc.model_out(await svc.get_model(db, model_id)))


@router.patch("/models/{model_id}", response_model=AIModelOut)
async def update_model(model_id: str, body: AIModelUpdate, user: CurrentUser = Depends(require(Perm.AI_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> AIModelOut:
    return AIModelOut(**svc.model_out(await svc.update_model(db, user, model_id, body)))


@router.post("/models/{model_id}/versions", response_model=AIModelVersionOut, status_code=201)
async def add_version(model_id: str, body: AIModelVersionCreate, user: CurrentUser = Depends(require(Perm.AI_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> AIModelVersionOut:
    await check_rate_limit("admin", user.id)
    return AIModelVersionOut.model_validate(await svc.add_version(db, user, model_id, body))


@router.post("/models/{model_id}/versions/{version_id}/activate", response_model=AIModelVersionOut)
async def activate_version(model_id: str, version_id: str, user: CurrentUser = Depends(require(Perm.AI_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> AIModelVersionOut:
    return AIModelVersionOut.model_validate(await svc.activate_version(db, user, model_id, version_id))


# ------------------------------------------------------------------ profiles
@router.get("/profiles", response_model=list[AIProfileOut])
async def list_profiles(include_inactive: bool = False, kind: str | None = None, user: CurrentUser = Depends(require(Perm.AI_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> list[AIProfileOut]:
    return [AIProfileOut(**p) for p in await svc.list_profiles(db, user, include_inactive=include_inactive, kind=kind)]


@router.post("/profiles", response_model=AIProfileOut, status_code=201)
async def create_profile(body: AIProfileCreate, user: CurrentUser = Depends(require(Perm.AI_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> AIProfileOut:
    await check_rate_limit("admin", user.id)
    return await _profile_out(db, user, await svc.create_profile(db, user, body))


@router.get("/catalog", response_model=AICatalog)
async def catalog(user: CurrentUser = Depends(require(Perm.AI_READ))) -> AICatalog:  # noqa: ARG001
    return AICatalog(**svc.catalog())


@router.get("/profiles/{profile_id}", response_model=AIProfileOut)
async def get_profile(profile_id: str, user: CurrentUser = Depends(require(Perm.AI_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> AIProfileOut:
    return await _profile_out(db, user, await svc.get_profile(db, user, profile_id))


@router.patch("/profiles/{profile_id}", response_model=AIProfileOut)
async def update_profile(profile_id: str, body: AIProfileUpdate, user: CurrentUser = Depends(require(Perm.AI_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> AIProfileOut:
    return await _profile_out(db, user, await svc.update_profile(db, user, profile_id, body))


@router.delete("/profiles/{profile_id}", response_model=AIProfileOut)
async def deactivate_profile(profile_id: str, user: CurrentUser = Depends(require(Perm.AI_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> AIProfileOut:
    return await _profile_out(db, user, await svc.deactivate_profile(db, user, profile_id))


@router.post("/profiles/{profile_id}/set-default", response_model=AIProfileOut)
async def set_default(profile_id: str, user: CurrentUser = Depends(require(Perm.AI_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> AIProfileOut:
    return await _profile_out(db, user, await svc.set_default(db, user, profile_id))


@router.post("/profiles/{profile_id}/preview", response_model=RiskPreviewOut)
async def preview(profile_id: str, body: AIProfilePreviewIn, user: CurrentUser = Depends(require(Perm.AI_MANAGE, Perm.RISK_READ, any_of=True)), db: AsyncSession = Depends(get_db, scope="function")) -> RiskPreviewOut:
    profile = await svc.get_profile(db, user, profile_id)

    def _t(v):  # noqa: ANN001, ANN202
        if v is None:
            return None
        return float(v) if isinstance(v, int | float) else epoch(v)

    events = [{"id": e.id or f"e{i}", "event_type": e.event_type, "started_at": _t(e.started_at), "ended_at": _t(e.ended_at), "confidence": e.confidence, "quality": e.quality, "severity": e.severity, "source": e.source} for i, e in enumerate(body.events)]
    return RiskPreviewOut(**svc.preview(profile, events, disabled_signals=set(body.disabled_signals), at=_t(body.at), step=body.timeline_step))

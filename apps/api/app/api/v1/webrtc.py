"""Настройки WebRTC для live-наблюдения (ТЗ §6; ADR-021): ICE-серверы задаются окружением стенда."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends

from ...core.config import settings
from ..deps import CurrentUser, get_current_user

router = APIRouter(prefix="/webrtc", tags=["webrtc"])


@router.get("/config")
async def webrtc_config(_: CurrentUser = Depends(get_current_user)) -> dict[str, Any]:
    # Пусто — только прямые (host) кандидаты: хватает внутри сети кампуса. Между сетями нужен TURN.
    return {"ice_servers": settings.webrtc_ice_servers}

"""Session risk и объяснимость (ТЗ §15, §27)."""

from __future__ import annotations

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from ...core.db import get_db
from ...core.rbac import Perm
from ...core.time import epoch
from ...schemas.risk import RiskExplanation, RiskPreviewIn, RiskPreviewOut, RiskTimelineOut, RiskTimelinePoint, SessionRiskOut
from ...services import openproctor
from ...services import risk as svc
from ...services import sessions as session_service
from ...services import verdict as verdict_service
from ..deps import CurrentUser, require

router = APIRouter(tags=["risk"])
VERDICT_KEYS = ("verdict", "verdict_override", "override_reason", "override_at", "ai_summary")


@router.get("/sessions/{session_id}/risk", response_model=RiskExplanation)
async def session_risk(session_id: str, user: CurrentUser = Depends(require(Perm.RISK_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> RiskExplanation:
    session = await session_service.get_session_for_user(db, session_id, user)
    r = await svc.explain_session(db, session)
    verdict = {k: v for k, v in verdict_service.verdict_fields(session).items() if k in VERDICT_KEYS}
    return RiskExplanation(
        session_id=session.id, session_status=session.status.value, risk=SessionRiskOut.model_validate(r["risk"]).model_copy(update=verdict) if r.get("risk") else None, evaluated_at=r["evaluated_at"], reference=r["reference"],
        score=r["score"], raw_score=r["raw_score"], level=r["level"], academic_score=r["academic_score"], technical_score=r["technical_score"], contributions=r["contributions"], interactions=r["interactions"],
        technical=r["technical"], unconfirmed=r["unconfirmed"], profile=r["profile"], excluded_incidents=r["excluded_incidents"], evidence_trigger=r["evidence_trigger"], violations=r["n"], total_severity=r["total_severity"], **verdict,
    )


@router.get("/sessions/{session_id}/risk/timeline", response_model=RiskTimelineOut)
async def session_risk_timeline(session_id: str, user: CurrentUser = Depends(require(Perm.RISK_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> RiskTimelineOut:
    session = await session_service.get_session_for_user(db, session_id, user)
    rows = await svc.risk_timeline(db, session)
    return RiskTimelineOut(session_id=session.id, profile_version=openproctor.RISK_PROFILE_VERSION, rule_version=openproctor.RULE_VERSION, points=[RiskTimelinePoint(at=r.at, score=r.score, raw_score=r.raw_score, level=r.level, technical_score=r.technical_score, top_factors=r.contributions) for r in rows])


@router.post("/risk/preview", response_model=RiskPreviewOut)
async def preview(body: RiskPreviewIn, user: CurrentUser = Depends(require(Perm.AI_MANAGE, Perm.RISK_READ, any_of=True)), db: AsyncSession = Depends(get_db, scope="function")) -> RiskPreviewOut:  # noqa: ARG001
    def _t(v):  # noqa: ANN001, ANN202
        if v is None:
            return None
        return float(v) if isinstance(v, int | float) else epoch(v)

    events = [{"id": e.id or f"e{i}", "event_type": e.event_type, "started_at": _t(e.started_at), "ended_at": _t(e.ended_at), "confidence": e.confidence, "quality": e.quality, "severity": e.severity, "source": e.source} for i, e in enumerate(body.events)]
    return RiskPreviewOut(**svc.preview(body.profile, events, disabled_signals=set(body.disabled_signals), at=_t(body.at), step=body.timeline_step))

"""Личность перед попыткой HYBRID_IDENTITY (ADR-013, ADR-HYBRID-001).

Проверка личности — единственная фаза, в которой профиль отличается от LOCAL_ONLY. Попытка
допускается к старту только по серверной записи допуска (``LocalIdentityConfirmation``):
статус READY ставит сервер, флаг интерфейса ничего не решает.

- ``POST /sessions/{id}/identity-hybrid/in-person`` (``identity.review``) — сотрудник
  подтвердил личность очно или по утверждённой ручной процедуре. Изображение не принимается,
  самоподтверждение запрещено (как у ``identity-local/in-person``).
- Серверная проверка 1:1 с PAD (``identity-hybrid/challenge`` и ``identity-hybrid/verify``) —
  карточка HYB-02. До неё попытка HYBRID_IDENTITY проходит личность только через сотрудника.
"""

from fastapi import APIRouter, Depends, Request
from sqlalchemy.ext.asyncio import AsyncSession

from app.authz import authorize_session
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.device_enrollment_api import InPersonConfirm, confirm_session
from app.errors import api_error
from app.models import ExamSession, SessionStatus
from app.processing_policy import HYBRID_IDENTITY, attempt_profile, policy_conflict
from app.schemas import LifecycleResponse

router = APIRouter(tags=["identity"])


def hybrid_identity_step(session: ExamSession) -> None:
    """Подтверждение HYBRID — только для такой попытки и только на шаге проверки личности."""
    if attempt_profile(session) != HYBRID_IDENTITY:
        raise policy_conflict(["PROCESSING_PROFILE"])
    if session.status != SessionStatus.IDENTITY_CHECK:
        raise api_error(
            409, "SESSION_STATE_INVALID", "Identity is not being checked", status=session.status
        )


@router.post("/sessions/{session_id}/identity-hybrid/in-person", response_model=LifecycleResponse)
async def hybrid_in_person(
    session_id: str,
    payload: InPersonConfirm,
    request: Request,
    principal: Principal = Depends(require_permission("identity.review")),
    db: AsyncSession = Depends(get_db),
) -> LifecycleResponse:
    """Утверждённая альтернатива: сотрудник проверил личность студента без передачи биометрии."""
    session = await authorize_session(db, principal, session_id, lock=True)
    hybrid_identity_step(session)
    if session.student_id == principal.user.id:
        raise api_error(403, "SELF_CONFIRMATION_FORBIDDEN", "Another employee must confirm")
    return await confirm_session(
        db,
        session,
        method="IN_PERSON",
        enrollment_id=None,
        confirmed_by=principal.user.id,
        request=request,
    )

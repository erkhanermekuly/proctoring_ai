"""Режим прокторинга сессии (ТЗ §5) и ограничения живого наблюдения.

Режим фиксируется в снимке политики при создании сессии (``policy_snapshot["mode"]``, по
умолчанию HYBRID). MANUAL, HYBRID и FULL_AI используют один конвейер событий и инцидентов:
решение по инциденту всегда принимает человек. В RECORDED_REVIEW live-проктора нет: пока
попытка не завершена (COMPLETED/TERMINATED), сообщения студенту, ручные инциденты, эскалация и
досрочное завершение отклоняются (409 ``LIVE_PROCTORING_DISABLED``), а решения по инцидентам
принимаются после экзамена (409 ``REVIEW_AFTER_EXAM``). Проверка личности остаётся доступной:
она открывает старт попытки.
"""

from app.errors import api_error
from app.models import OPEN_SESSION_STATUSES, ExamSession
from app.session_rules import PROCTORING_MODES

DEFAULT_MODE = "HYBRID"
RECORDED_REVIEW = "RECORDED_REVIEW"


def session_mode(session: ExamSession) -> str:
    """Режим из снимка политики сессии; неизвестное или отсутствующее значение — HYBRID."""
    mode = (session.policy_snapshot or {}).get("mode")
    return mode if mode in PROCTORING_MODES else DEFAULT_MODE


def awaiting_recorded_review(session: ExamSession) -> bool:
    """RECORDED_REVIEW и попытка ещё не завершена: живое наблюдение и review недоступны."""
    return session_mode(session) == RECORDED_REVIEW and session.status in OPEN_SESSION_STATUSES


def ensure_live_proctoring(session: ExamSession) -> None:
    """Сообщения, ручные инциденты, эскалация и завершение — только при живом наблюдении."""
    if awaiting_recorded_review(session):
        raise api_error(
            409,
            "LIVE_PROCTORING_DISABLED",
            "Live proctoring is disabled for this session: incidents are reviewed after the exam",
            mode=RECORDED_REVIEW,
            status=str(session.status),
        )


def ensure_review_allowed(session: ExamSession) -> None:
    """В RECORDED_REVIEW решения по инцидентам принимаются после завершения попытки."""
    if awaiting_recorded_review(session):
        raise api_error(
            409,
            "REVIEW_AFTER_EXAM",
            "Incidents of this session are reviewed after the exam is finished",
            mode=RECORDED_REVIEW,
            status=str(session.status),
        )

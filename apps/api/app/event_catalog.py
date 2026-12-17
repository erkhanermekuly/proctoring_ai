"""Нормализованный каталог событий прокторинга (ТЗ §34).

Серьёзность события определяет сервер: клиент не может понизить PHONE_DETECTED до
«технического» события или поднять шум до нарушения. Технические события (потеря камеры,
микрофона, сети) не являются нарушением (ТЗ §1, §23) и образуют отдельные инциденты вида
TECHNICAL, которые нельзя подтвердить как нарушение.
"""

from app.models import Severity

EVENT_SEVERITY: dict[str, Severity] = {
    "FACE_MISSING": Severity.MEDIUM,
    "MULTIPLE_FACES": Severity.HIGH,
    # В кадре человек, не совпадающий с эталоном лица, снятым перед экзаменом.
    "IDENTITY_MISMATCH": Severity.HIGH,
    "HEAD_AWAY": Severity.LOW,
    "TAB_HIDDEN": Severity.MEDIUM,
    "WINDOW_BLUR": Severity.LOW,
    "FULLSCREEN_EXIT": Severity.MEDIUM,
    "SCREEN_SHARE_STOP": Severity.HIGH,
    "SCREEN_TRACK_ENDED": Severity.HIGH,
    "CAMERA_LOST": Severity.TECHNICAL,
    "MIC_LOST": Severity.TECHNICAL,
    "COPY_PASTE": Severity.LOW,
    "NETWORK_LOST": Severity.TECHNICAL,
    "PHONE_DETECTED": Severity.HIGH,
    "BOOK_PAPER_DETECTED": Severity.MEDIUM,
    "VOICE_ACTIVITY": Severity.LOW,
    "MULTIPLE_SPEAKERS": Severity.HIGH,
    # Ручной инцидент проктора: серьёзность задаёт проктор, значение здесь — по умолчанию.
    "PROCTOR_MANUAL": Severity.MEDIUM,
}
# Server-side ownership of AI signals; never trust the client-supplied source.
AI_EVENT_DETECTORS = {
    "FACE_MISSING": "face",
    "MULTIPLE_FACES": "face",
    "IDENTITY_MISMATCH": "face",
    "HEAD_AWAY": "head_pose",
    "PHONE_DETECTED": "objects",
    "BOOK_PAPER_DETECTED": "objects",
    "VOICE_ACTIVITY": "audio",
    "MULTIPLE_SPEAKERS": "audio",
}

EVENT_TYPES = frozenset(EVENT_SEVERITY)
# PROCTOR_MANUAL создаёт только проктор (POST /sessions/{id}/incidents), не браузер студента.
SERVER_ONLY_EVENT_TYPES = frozenset({"PROCTOR_MANUAL"})
CLIENT_EVENT_TYPES = EVENT_TYPES - SERVER_ONLY_EVENT_TYPES
TECHNICAL_EVENT_TYPES = frozenset(
    name for name, severity in EVENT_SEVERITY.items() if severity == Severity.TECHNICAL
)
# События, которые создаёт сервер, получают отрицательные sequence_number: положительная
# нумерация принадлежит клиенту (outbox), и серверное событие не должно с ней конфликтовать.
MANUAL_EVENT_SOURCE = "proctor"


def is_technical_event(event_type: str) -> bool:
    return event_type in TECHNICAL_EVENT_TYPES


def incident_title(event_type: str) -> str:
    """Англоязычный запасной заголовок; UI локализует по primary_event_type."""
    return event_type.replace("_", " ").title()

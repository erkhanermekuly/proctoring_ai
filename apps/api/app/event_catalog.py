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
    # HYBRID_IDENTITY: на устройстве нет опорного шаблона или модели — непрерывность личности
    # не подтверждается. Это не несовпадение: личность проверяет сотрудник (ADR-013, HYB-04).
    "IDENTITY_UNAVAILABLE": Severity.TECHNICAL,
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

# Политика `local-1` (LOCAL_ONLY): событие описывается типом и версией детектора из этого
# справочника. Другая версия для типа — не «новая модель», а нарушение закрытой схемы (422).
# Расшифровка версий: docs/ai/model-cards.md; тот же справочник у клиента —
# apps/web/src/proctoring/localEventOutbox.ts.
LOCAL_MODEL_VERSIONS: dict[str, str] = {
    "TAB_HIDDEN": "browser-1",
    "WINDOW_BLUR": "browser-1",
    "FULLSCREEN_EXIT": "browser-1",
    "SCREEN_SHARE_STOP": "browser-1",
    "SCREEN_TRACK_ENDED": "browser-1",
    "CAMERA_LOST": "browser-1",
    "MIC_LOST": "browser-1",
    "COPY_PASTE": "browser-1",
    "NETWORK_LOST": "browser-1",
    "FACE_MISSING": "face-1",
    "MULTIPLE_FACES": "face-1",
    "HEAD_AWAY": "face-1",
    "IDENTITY_MISMATCH": "identity-1",
    "PHONE_DETECTED": "obj-1",
    "BOOK_PAPER_DETECTED": "obj-1",
    "VOICE_ACTIVITY": "audio-1",
    "MULTIPLE_SPEAKERS": "audio-1",
}

# Политика `hybrid-1`: справочник `local-1` и событие о потере непрерывности личности. Справочник
# `local-1` заморожен вместе с режимом LOCAL_ONLY и этим событием не расширяется.
HYBRID_ONLY_MODEL_VERSIONS: dict[str, str] = {"IDENTITY_UNAVAILABLE": "identity-1"}
MODEL_VERSIONS_BY_POLICY: dict[str, dict[str, str]] = {
    "local-1": LOCAL_MODEL_VERSIONS,
    "hybrid-1": {**LOCAL_MODEL_VERSIONS, **HYBRID_ONLY_MODEL_VERSIONS},
}

EVENT_TYPES = frozenset(EVENT_SEVERITY)
# PROCTOR_MANUAL создаёт только проктор (POST /sessions/{id}/incidents), не браузер студента.
SERVER_ONLY_EVENT_TYPES = frozenset({"PROCTOR_MANUAL"})
# Типы, общие для всех профилей; события `hybrid-1` принимаются только от его попыток.
CLIENT_EVENT_TYPES = EVENT_TYPES - SERVER_ONLY_EVENT_TYPES - HYBRID_ONLY_MODEL_VERSIONS.keys()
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

"""Конечные автоматы сущностей (ТЗ §35) из packages/contracts/states.json."""

from __future__ import annotations

import json
import os
from enum import StrEnum
from functools import lru_cache
from pathlib import Path
from typing import Any

from .errors import InvalidTransition


class SessionStatus(StrEnum):
    CREATED = "CREATED"
    SYSTEM_CHECK = "SYSTEM_CHECK"
    IDENTITY_CHECK = "IDENTITY_CHECK"
    READY = "READY"
    IN_PROGRESS = "IN_PROGRESS"
    TEMP_OFFLINE = "TEMP_OFFLINE"
    SUBMITTING = "SUBMITTING"
    COMPLETED = "COMPLETED"
    TERMINATED = "TERMINATED"


class IncidentStatus(StrEnum):
    NEW = "NEW"
    AUTO_GROUPED = "AUTO_GROUPED"
    NEEDS_REVIEW = "NEEDS_REVIEW"
    CONFIRMED = "CONFIRMED"
    REJECTED = "REJECTED"
    INCONCLUSIVE = "INCONCLUSIVE"
    APPEALED = "APPEALED"
    RESOLVED = "RESOLVED"


class ExamStatus(StrEnum):
    DRAFT = "DRAFT"
    PUBLISHED = "PUBLISHED"
    ARCHIVED = "ARCHIVED"


class AppealStatus(StrEnum):
    SUBMITTED = "SUBMITTED"
    UNDER_REVIEW = "UNDER_REVIEW"
    ACCEPTED = "ACCEPTED"
    REJECTED = "REJECTED"


class MediaStatus(StrEnum):
    PENDING = "PENDING"
    UPLOADED = "UPLOADED"
    VERIFIED = "VERIFIED"
    FAILED = "FAILED"
    DELETED = "DELETED"


class ProctoringMode(StrEnum):
    MANUAL = "MANUAL"
    HYBRID = "HYBRID"
    FULL_AI = "FULL_AI"
    RECORDED_REVIEW = "RECORDED_REVIEW"


ACTIVE_SESSION_STATES = {SessionStatus.IN_PROGRESS, SessionStatus.TEMP_OFFLINE}
TERMINAL_SESSION_STATES = {SessionStatus.COMPLETED, SessionStatus.TERMINATED}


def _contracts_dir() -> Path:
    if os.environ.get("PROCTORING_CONTRACTS_DIR"):
        return Path(os.environ["PROCTORING_CONTRACTS_DIR"])
    return Path(__file__).resolve().parents[4] / "packages" / "contracts"


@lru_cache(maxsize=1)
def states_document() -> dict[str, Any]:
    p = _contracts_dir() / "states.json"
    return json.loads(p.read_text(encoding="utf-8"))


@lru_cache(maxsize=1)
def event_catalog() -> dict[str, Any]:
    p = _contracts_dir() / "events.json"
    return json.loads(p.read_text(encoding="utf-8"))


@lru_cache(maxsize=1)
def event_index() -> dict[str, dict[str, Any]]:
    return {e["type"]: e for e in event_catalog()["events"]}


def event_types() -> set[str]:
    return set(event_index().keys())


def is_technical_event(event_type: str) -> bool:
    e = event_index().get(event_type)
    return bool(e and e["category"] == "technical")


def can_transition(machine: str, current: str, target: str) -> bool:
    return target in states_document()[machine]["transitions"].get(current, [])


def assert_transition(machine: str, current: str, target: str) -> None:
    if not can_transition(machine, current, target):
        raise InvalidTransition(f"Недопустимый переход {machine}: {current} → {target}")

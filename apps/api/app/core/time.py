"""Серверное время — единственный источник истины (ТЗ §11, §17: все timestamps в UTC)."""

from __future__ import annotations

from datetime import UTC, datetime


def utcnow() -> datetime:
    return datetime.now(UTC)


def to_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def iso(dt: datetime | None) -> str | None:
    d = to_utc(dt)
    return None if d is None else d.isoformat().replace("+00:00", "Z")


def epoch(dt: datetime | None) -> float | None:
    d = to_utc(dt)
    return None if d is None else d.timestamp()


def from_epoch(ts: float) -> datetime:
    return datetime.fromtimestamp(ts, tz=UTC)

"""Единый слой работы со временем.

MySQL ``DATETIME`` не хранит часовой пояс: драйвер возвращает naive-значения, а из API
приходят aware-значения. Смешение приводило к ``TypeError`` при сравнении и к датам без
суффикса ``Z`` в ответах. ``UTCDateTime`` нормализует значения на границе БД: в базу
уходит naive UTC, из базы возвращается aware UTC.
"""

from datetime import UTC, datetime
from typing import Any

from sqlalchemy import DateTime
from sqlalchemy.dialects import mysql
from sqlalchemy.engine import Dialect
from sqlalchemy.types import TypeDecorator, TypeEngine


def utc_now() -> datetime:
    return datetime.now(UTC)


def as_utc(value: datetime) -> datetime:
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)


def as_utc_or_none(value: datetime | None) -> datetime | None:
    return None if value is None else as_utc(value)


class UTCDateTime(TypeDecorator[datetime]):
    """DateTime, который всегда возвращает aware UTC независимо от диалекта.

    В MySQL колонка создаётся как DATETIME(6): без долей секунды MySQL округляет время
    (до +0,5 с в будущее), из-за чего повтор идентичного события выглядел конфликтом, а
    записи одной секунды теряли порядок.
    """

    impl = DateTime(timezone=True)
    cache_ok = True

    def load_dialect_impl(self, dialect: Dialect) -> TypeEngine[Any]:
        if dialect.name in {"mysql", "mariadb"}:
            return dialect.type_descriptor(mysql.DATETIME(fsp=6))
        return dialect.type_descriptor(DateTime(timezone=True))

    def process_bind_param(self, value: Any, dialect: Dialect) -> datetime | None:
        if value is None:
            return None
        if not isinstance(value, datetime):
            raise TypeError(f"UTCDateTime expects datetime, got {type(value).__name__}")
        utc_value = as_utc(value)
        if dialect.name in {"mysql", "mariadb", "sqlite"}:
            return utc_value.replace(tzinfo=None)
        return utc_value

    def process_result_value(self, value: Any, dialect: Dialect) -> datetime | None:
        if value is None:
            return None
        if isinstance(value, str):
            value = datetime.fromisoformat(value)
        return as_utc(value)

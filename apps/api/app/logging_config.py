"""Структурированные JSON-логи API и worker (ТЗ §25).

Каждая строка — один JSON-объект: ``ts`` (UTC), ``level``, ``logger``, ``service``,
``message``, ``correlation_id`` (из контекста запроса, см. ``app.middleware``) и поля из
``extra=...``. Access-лог uvicorn отключается: запросы пишет собственный middleware без query
string (в ней бывают e-mail и ФИО из поиска) и с шаблоном маршрута вместо фактического пути.

Переменные окружения (эксплуатация, не часть ``Settings``):
- ``LOG_LEVEL`` — уровень корневого логгера (по умолчанию ``INFO``);
- ``LOG_FORMAT`` — ``json`` (по умолчанию) или ``text`` для локальной отладки.
"""

import json
import logging
import os
import sys
from contextvars import ContextVar
from datetime import UTC, datetime
from typing import Any

correlation_id_var: ContextVar[str | None] = ContextVar("correlation_id", default=None)

# Атрибуты LogRecord, которые не относятся к полям ``extra``.
_STANDARD_ATTRIBUTES = frozenset(
    {
        "args",
        "asctime",
        "created",
        "exc_info",
        "exc_text",
        "filename",
        "funcName",
        "levelname",
        "levelno",
        "lineno",
        "message",
        "module",
        "msecs",
        "msg",
        "name",
        "pathname",
        "process",
        "processName",
        "relativeCreated",
        "stack_info",
        "taskName",
        "thread",
        "threadName",
        "color_message",
    }
)
_HANDLER_MARK = "_proctoring_handler"


def _jsonable(value: Any) -> Any:
    if value is None or isinstance(value, str | int | float | bool):
        return value
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, list | tuple):
        return [_jsonable(item) for item in value]
    if isinstance(value, dict):
        return {str(key): _jsonable(item) for key, item in value.items()}
    return str(value)


class JsonFormatter(logging.Formatter):
    """Одна запись — одна строка JSON; исключения — в полях ``exc_type``/``exception``."""

    def __init__(self, service: str) -> None:
        super().__init__()
        self.service = service

    def format(self, record: logging.LogRecord) -> str:
        timestamp = datetime.fromtimestamp(record.created, UTC)
        payload: dict[str, Any] = {
            "ts": timestamp.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "level": record.levelname.lower(),
            "logger": record.name,
            "service": self.service,
            "message": record.getMessage(),
        }
        correlation_id = getattr(record, "correlation_id", None) or correlation_id_var.get()
        if correlation_id:
            payload["correlation_id"] = correlation_id
        for key, value in record.__dict__.items():
            if key in _STANDARD_ATTRIBUTES or key.startswith("_") or key in payload:
                continue
            payload[key] = _jsonable(value)
        if record.exc_info and record.exc_info[0] is not None:
            payload["exc_type"] = record.exc_info[0].__name__
            payload["exception"] = self.formatException(record.exc_info)
        if record.stack_info:
            payload["stack"] = self.formatStack(record.stack_info)
        return json.dumps(payload, ensure_ascii=False)


class TextFormatter(logging.Formatter):
    """Человекочитаемый формат для локальной разработки (LOG_FORMAT=text)."""

    def __init__(self, service: str) -> None:
        super().__init__("%(asctime)s %(levelname)s %(name)s [%(correlation_id)s] %(message)s")
        self.service = service

    def format(self, record: logging.LogRecord) -> str:
        if not getattr(record, "correlation_id", None):
            record.correlation_id = correlation_id_var.get() or "-"
        return super().format(record)


def configure_logging(service: str, *, level: str | None = None, fmt: str | None = None) -> None:
    """Идемпотентно ставит JSON-обработчик на корневой логгер и перенастраивает uvicorn.

    Чужие обработчики (например, pytest) не удаляются; повторный вызов только обновляет
    формат и уровень. ``logging.basicConfig`` после этого ничего не делает.
    """
    level_name = (level or os.environ.get("LOG_LEVEL") or "INFO").upper()
    format_name = (fmt or os.environ.get("LOG_FORMAT") or "json").lower()
    formatter: logging.Formatter = (
        TextFormatter(service) if format_name == "text" else JsonFormatter(service)
    )
    root = logging.getLogger()
    handler = next((item for item in root.handlers if getattr(item, _HANDLER_MARK, False)), None)
    if handler is None:
        handler = logging.StreamHandler(sys.stderr)
        setattr(handler, _HANDLER_MARK, True)
        root.addHandler(handler)
    handler.setFormatter(formatter)
    root.setLevel(getattr(logging, level_name, logging.INFO))

    # Логи uvicorn идут через корневой обработчик (JSON); собственный access-лог uvicorn
    # выключен — его заменяет app.middleware (без query string, с шаблоном маршрута).
    for name in ("uvicorn", "uvicorn.error"):
        uvicorn_logger = logging.getLogger(name)
        uvicorn_logger.handlers = []
        uvicorn_logger.propagate = True
    access_logger = logging.getLogger("uvicorn.access")
    access_logger.handlers = []
    access_logger.propagate = False
    access_logger.disabled = True
    # HTTP-клиенты пишут полный URL запроса на INFO (адреса интеграций с query string).
    for name in ("httpx", "httpcore", "urllib3"):
        logging.getLogger(name).setLevel(logging.WARNING)

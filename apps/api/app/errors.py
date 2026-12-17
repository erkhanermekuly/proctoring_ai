"""Единый формат ошибок API: ``{"detail": {"code": "UPPER_SNAKE", "message": "...", ...}}``.

Фронтенд переводит ``errors.codes.<CODE>``; ``message`` — англоязычный запасной текст для
журналов и неизвестных кодов. Новые и изменённые эндпоинты используют только этот формат.
"""

from typing import Any

from fastapi import HTTPException


def api_error(status_code: int, code: str, message: str, **extra: Any) -> HTTPException:
    return HTTPException(
        status_code=status_code, detail={"code": code, "message": message, **extra}
    )

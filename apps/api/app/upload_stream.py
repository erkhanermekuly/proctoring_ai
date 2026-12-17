"""Потоковое чтение тела загрузки без открытой транзакции БД (evidence, снимки личности).

Вызывающий код до чтения тела завершает транзакцию (commit), чтобы медленный клиент не держал
соединение пула; здесь тело пишется во временный файл (в памяти до ``memory_limit``) с
контролем размера и SHA-256, сигнатуру проверяет вызывающий по первым байтам.
"""

from collections.abc import Callable
from dataclasses import dataclass
from tempfile import SpooledTemporaryFile
from typing import IO

from fastapi import HTTPException, Request

HEAD_BYTES = 16


@dataclass
class SpooledUpload:
    stream: IO[bytes]
    sha256: str
    size: int
    head: bytes

    def close(self) -> None:
        self.stream.close()


async def spool_request_body(
    request: Request,
    *,
    max_size: int,
    memory_limit: int,
    too_large: Callable[[], HTTPException],
) -> SpooledUpload:
    """Читает тело целиком; больше ``max_size`` байт — ``too_large()``."""
    import hashlib

    digest = hashlib.sha256()
    received = 0
    head = b""
    stream = SpooledTemporaryFile(max_size=memory_limit)  # noqa: SIM115 - закрывает вызывающий
    try:
        async for chunk in request.stream():
            received += len(chunk)
            if received > max_size:
                raise too_large()
            if len(head) < HEAD_BYTES:
                head += chunk[: HEAD_BYTES - len(head)]
            digest.update(chunk)
            stream.write(chunk)
        stream.seek(0)
        return SpooledUpload(stream=stream, sha256=digest.hexdigest(), size=received, head=head)
    except BaseException:
        stream.close()
        raise

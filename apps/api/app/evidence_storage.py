"""Закрытое объектное хранилище (MinIO). Браузер к нему не обращается: чтение идёт через
API (``/api/v1/media/<token>``), запись — потоковой загрузкой через API."""

from collections.abc import Iterator
from contextlib import contextmanager
from typing import BinaryIO, Protocol

from minio import Minio
from minio.error import S3Error

from app.config import get_settings

CHUNK_SIZE = 256 * 1024


class ObjectNotFoundError(Exception):
    pass


class EvidenceStorage(Protocol):
    def put(self, object_key: str, stream: BinaryIO, size: int, content_type: str) -> None: ...
    def remove(self, object_key: str) -> None: ...
    def stat(self, object_key: str) -> int:
        """Размер объекта в байтах; ObjectNotFoundError, если объекта нет."""

    def open(self, object_key: str, offset: int = 0, length: int | None = None) -> Iterator[bytes]:
        """Потоковое чтение диапазона объекта кусками; закрывает соединение по завершении."""


class MinioEvidenceStorage:
    def __init__(self) -> None:
        settings = get_settings()
        self.bucket = settings.minio_evidence_bucket
        self.client = Minio(
            settings.minio_endpoint,
            access_key=settings.minio_access_key,
            secret_key=settings.minio_secret_key,
            secure=settings.minio_secure,
            region=settings.minio_region,
        )
        self._bucket_ready = False

    def _ensure_private_bucket(self) -> None:
        if self._bucket_ready:
            return
        if not self.client.bucket_exists(self.bucket):
            self.client.make_bucket(self.bucket)
        self._bucket_ready = True

    def put(self, object_key: str, stream: BinaryIO, size: int, content_type: str) -> None:
        self._ensure_private_bucket()
        self.client.put_object(self.bucket, object_key, stream, size, content_type=content_type)

    def remove(self, object_key: str) -> None:
        self.client.remove_object(self.bucket, object_key)

    def stat(self, object_key: str) -> int:
        try:
            return int(self.client.stat_object(self.bucket, object_key).size or 0)
        except S3Error as error:
            if error.code in {"NoSuchKey", "NoSuchBucket", "NoSuchObject"}:
                raise ObjectNotFoundError(object_key) from error
            raise

    def open(self, object_key: str, offset: int = 0, length: int | None = None) -> Iterator[bytes]:
        with self._response(object_key, offset, length) as response:
            yield from response.stream(CHUNK_SIZE)

    @contextmanager
    def _response(self, object_key: str, offset: int, length: int | None):  # noqa: ANN202
        try:
            response = self.client.get_object(
                self.bucket, object_key, offset=offset, length=length or 0
            )
        except S3Error as error:
            if error.code in {"NoSuchKey", "NoSuchBucket", "NoSuchObject"}:
                raise ObjectNotFoundError(object_key) from error
            raise
        try:
            yield response
        finally:
            response.close()
            response.release_conn()

    def ping(self) -> bool:
        """Проверка доступности хранилища для /ready."""
        self.client.bucket_exists(self.bucket)
        return True


_storage: EvidenceStorage | None = None


def get_evidence_storage() -> EvidenceStorage:
    global _storage
    if _storage is None:
        _storage = MinioEvidenceStorage()
    return _storage

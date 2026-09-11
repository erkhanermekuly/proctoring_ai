"""MinIO / S3-совместимое хранилище (ТЗ §21): presigned URL, buckets, SSE, object key.

MinIO не публикуется наружу напрямую; клиент получает короткоживущие signed URL.
"""

from __future__ import annotations

import asyncio
from datetime import datetime
from functools import lru_cache
from typing import Any

import boto3
from botocore.client import Config
from botocore.exceptions import ClientError

from .config import settings
from .time import utcnow


def object_key(
    *,
    tenant_id: str,
    exam_id: str,
    session_id: str,
    media_id: str,
    ext: str,
    incident_id: str | None = None,
    at: datetime | None = None,
) -> str:
    """tenant/{tenant_id}/exam/{exam_id}/session/{session_id}/{yyyy}/{mm}/{dd}/{incident_id}/{media_id}.{ext}"""
    at = at or utcnow()
    inc = incident_id or "no-incident"
    return f"tenant/{tenant_id}/exam/{exam_id}/session/{session_id}/{at:%Y}/{at:%m}/{at:%d}/{inc}/{media_id}.{ext.lstrip('.')}"


@lru_cache(maxsize=2)
def _client(public: bool = False):  # noqa: ANN202
    endpoint = (settings.minio_public_endpoint if public else None) or settings.minio_endpoint
    return boto3.client(
        "s3",
        endpoint_url=endpoint,
        aws_access_key_id=settings.minio_access_key,
        aws_secret_access_key=settings.minio_secret_key,
        region_name=settings.minio_region,
        config=Config(signature_version="s3v4", s3={"addressing_style": "path"}, connect_timeout=3, read_timeout=10, retries={"max_attempts": 2}),
    )


def _sse_args() -> dict[str, Any]:
    return {"ServerSideEncryption": "AES256"} if settings.minio_sse_enabled else {}


class Storage:
    """Тонкая async-обёртка над boto3 (вызовы выполняются в thread pool)."""

    buckets = {
        "evidence": settings.minio_bucket_evidence,
        "exports": settings.minio_bucket_exports,
        "temp": settings.minio_bucket_temp,
        "avatars": settings.minio_bucket_avatars,
    }

    @staticmethod
    async def _run(fn, *args, **kwargs):  # noqa: ANN001, ANN205
        return await asyncio.to_thread(fn, *args, **kwargs)

    async def ensure_buckets(self) -> list[str]:
        c = _client()
        created = []
        for name in self.buckets.values():
            try:
                await self._run(c.head_bucket, Bucket=name)
            except ClientError:
                await self._run(c.create_bucket, Bucket=name)
                created.append(name)
        return created

    async def presign_put(self, bucket: str, key: str, *, content_type: str | None = None, ttl: int | None = None) -> dict[str, Any]:
        params: dict[str, Any] = {"Bucket": bucket, "Key": key}
        if content_type:
            params["ContentType"] = content_type
        params.update(_sse_args())
        url = await self._run(_client(public=True).generate_presigned_url, "put_object", Params=params, ExpiresIn=ttl or settings.presign_upload_ttl_seconds)
        headers = {"Content-Type": content_type} if content_type else {}
        if settings.minio_sse_enabled:
            headers["x-amz-server-side-encryption"] = "AES256"
        return {"url": url, "method": "PUT", "headers": headers, "expires_in": ttl or settings.presign_upload_ttl_seconds}

    async def presign_get(self, bucket: str, key: str, *, ttl: int | None = None, filename: str | None = None) -> str:
        params: dict[str, Any] = {"Bucket": bucket, "Key": key}
        if filename:
            params["ResponseContentDisposition"] = f'attachment; filename="{filename}"'
        return await self._run(_client(public=True).generate_presigned_url, "get_object", Params=params, ExpiresIn=ttl or settings.presign_download_ttl_seconds)

    async def head(self, bucket: str, key: str) -> dict[str, Any] | None:
        try:
            res = await self._run(_client().head_object, Bucket=bucket, Key=key)
        except ClientError as exc:
            if exc.response.get("Error", {}).get("Code") in ("404", "NoSuchKey", "NotFound"):
                return None
            raise
        return {"size": res.get("ContentLength"), "content_type": res.get("ContentType"), "etag": res.get("ETag", "").strip('"'), "sse": res.get("ServerSideEncryption"), "last_modified": res.get("LastModified")}

    async def get_bytes(self, bucket: str, key: str) -> bytes:
        res = await self._run(_client().get_object, Bucket=bucket, Key=key)
        return await self._run(res["Body"].read)

    async def put_bytes(self, bucket: str, key: str, data: bytes, *, content_type: str = "application/octet-stream") -> None:
        await self._run(_client().put_object, Bucket=bucket, Key=key, Body=data, ContentType=content_type, **_sse_args())

    async def delete(self, bucket: str, key: str) -> None:
        await self._run(_client().delete_object, Bucket=bucket, Key=key)

    async def bucket_usage(self, bucket: str, prefix: str = "") -> int:
        total = 0
        c = _client()
        token: str | None = None
        while True:
            kwargs: dict[str, Any] = {"Bucket": bucket, "Prefix": prefix, "MaxKeys": 1000}
            if token:
                kwargs["ContinuationToken"] = token
            res = await self._run(c.list_objects_v2, **kwargs)
            total += sum(o.get("Size", 0) for o in res.get("Contents", []))
            if not res.get("IsTruncated"):
                break
            token = res.get("NextContinuationToken")
        return total

    async def healthy(self) -> bool:
        try:
            await self._run(_client().list_buckets)
            return True
        except Exception:  # noqa: BLE001
            return False


storage = Storage()

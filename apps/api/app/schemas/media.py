"""Схемы evidence/media (ТЗ §16, §21)."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator

from .common import ORMModel

MediaKind = Literal["evidence_video", "evidence_audio", "screen_clip", "identity_capture", "answer_file"]
EVIDENCE_KINDS = {"evidence_video", "evidence_audio", "screen_clip"}


class PresignIn(BaseModel):
    session_id: str
    media_kind: MediaKind
    content_type: str = Field(..., max_length=128)
    ext: str = Field(..., min_length=1, max_length=16)
    incident_id: str | None = None
    client_event_ids: list[str] = Field(default_factory=list, max_length=100)
    started_at: datetime | None = None
    ended_at: datetime | None = None
    trigger_at: datetime | None = None
    pre_seconds: float | None = Field(None, ge=0, le=120)
    post_seconds: float | None = Field(None, ge=0, le=120)
    size_bytes: int | None = Field(None, ge=0)
    sha256: str | None = Field(None, min_length=64, max_length=64)
    codec: str | None = Field(None, max_length=64)
    duration_ms: int | None = Field(None, ge=0)

    @field_validator("ext")
    @classmethod
    def _ext(cls, v: str) -> str:
        v = v.strip().lstrip(".").lower()
        if not v.isalnum():
            raise ValueError("Недопустимое расширение файла")
        return v


class UploadInstructions(BaseModel):
    url: str | None
    method: str = "PUT"
    headers: dict[str, str] = Field(default_factory=dict)
    expires_in: int | None = None


class PresignOut(BaseModel):
    media_id: str
    bucket: str
    object_key: str
    status: str
    upload_mode: Literal["presigned", "backend_stream"]
    upload: UploadInstructions
    stream_upload_path: str
    retention_until: datetime | None = None
    server_time: datetime


class CompleteIn(BaseModel):
    sha256: str = Field(..., min_length=64, max_length=64)
    size_bytes: int = Field(..., ge=0)
    duration_ms: int | None = Field(None, ge=0)
    codec: str | None = Field(None, max_length=64)
    encrypted_client_side: bool = False
    etag: str | None = Field(None, max_length=128, description="ETag ответа MinIO на PUT (для проверки одиночной загрузки)")
    incident_id: str | None = None
    client_event_ids: list[str] = Field(default_factory=list, max_length=100)


class MediaOut(ORMModel):
    id: str
    organization_id: str
    exam_id: str | None = None
    session_id: str | None = None
    incident_id: str | None = None
    owner_id: str | None = None
    media_kind: str
    bucket: str
    object_key: str
    content_type: str | None = None
    codec: str | None = None
    duration_ms: int | None = None
    size_bytes: int | None = None
    sha256: str | None = None
    sha256_verified: bool
    started_at: datetime | None = None
    ended_at: datetime | None = None
    trigger_at: datetime | None = None
    pre_seconds: float | None = None
    post_seconds: float | None = None
    status: str
    encrypted_client_side: bool
    sse: str | None = None
    retention_until: datetime | None = None
    legal_hold: bool
    uploaded_at: datetime | None = None
    deleted_at: datetime | None = None
    upload_attempts: int
    meta: dict[str, Any] | None = None
    created_at: datetime
    updated_at: datetime


class DownloadOut(BaseModel):
    media_id: str
    url: str
    expires_in: int
    mode: Literal["view", "download"]
    content_type: str | None = None
    sha256: str | None = None


class LegalHoldIn(BaseModel):
    legal_hold: bool
    reason: str | None = Field(None, max_length=1000)


class RetentionResult(BaseModel):
    checked: int
    deleted: int
    skipped_legal_hold: int
    skipped_confirmed: int
    failed: int

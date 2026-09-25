"""Усиление безопасности (ТЗ §22): права на чтение настроек AI и политик, проверка формата
загружаемых доказательств и запрет стартовать в production с секретами по умолчанию.
"""

from __future__ import annotations

import uuid

import pytest
from sqlalchemy import select

from app.core.config import settings
from app.core.db import get_session_factory
from app.main import check_production_secrets
from app.models import User
from app.services.media import detect_media_format

CLOSED_PATHS = (
    "/api/v1/ai/models",
    "/api/v1/ai/models/active",
    "/api/v1/ai/profiles",
    "/api/v1/ai/catalog",
    "/api/v1/policies",
    "/api/v1/policies/defaults",
)


# --------------------------------------------------------------- права на чтение настроек
async def test_student_cannot_read_ai_settings_and_policies(client, student_headers) -> None:
    """Пороги детекторов и чувствительность показывают, при каких значениях сработает слежение."""
    for path in CLOSED_PATHS:
        r = await client.get(path, headers=student_headers)
        assert r.status_code == 403, f"{path} отдан студенту: {r.status_code}"


async def test_staff_still_reads_ai_settings_and_policies(client, teacher_headers, proctor_headers, committee_headers) -> None:
    """Преподаватель выбирает политику и AI-профиль, проктору нужен каталог событий."""
    assert (await client.get("/api/v1/policies", headers=teacher_headers)).status_code == 200
    assert (await client.get("/api/v1/ai/profiles", headers=teacher_headers)).status_code == 200
    assert (await client.get("/api/v1/ai/catalog", headers=proctor_headers)).status_code == 200
    assert (await client.get("/api/v1/policies", headers=committee_headers)).status_code == 200


# --------------------------------------------------------------- формат загружаемых доказательств
def test_detect_media_format_reads_signature_not_content_type() -> None:
    assert detect_media_format(b"\x1a\x45\xdf\xa3\x01\x00\x00\x00") == "webm"
    assert detect_media_format(b"\x00\x00\x00\x18ftypmp42") == "mp4"
    assert detect_media_format(b"OggS\x00\x02\x00\x00") == "ogg"
    assert detect_media_format(b"\xff\xd8\xff\xe0") == "jpg"
    assert detect_media_format(b"\x89PNG\r\n\x1a\n") == "png"
    # исполняемый файл под видом клипа и просто текст — не доказательства
    assert detect_media_format(b"MZ\x90\x00") is None
    assert detect_media_format(b"<?php system($_GET[0]); ?>") is None
    assert detect_media_format(b"") is None


async def test_upload_rejects_file_with_unknown_format(client, teacher_headers, student_headers) -> None:
    """Content-Type задаёт клиент, поэтому он не доверенный: решает сигнатура файла."""
    title = f"Upload {uuid.uuid4().hex[:6]}"
    r = await client.post("/api/v1/exams", json={"title": title, "duration_minutes": 20, "require_identity": False}, headers=teacher_headers)
    exam_id = r.json()["id"]
    await client.post(f"/api/v1/exams/{exam_id}/questions", json={"question_type": "true_false", "text": "2+2=4", "options": [{"text": "Верно", "is_correct": True}, {"text": "Неверно"}]}, headers=teacher_headers)
    await client.post(f"/api/v1/exams/{exam_id}/publish", headers=teacher_headers)
    async with get_session_factory()() as db:
        student = (await db.execute(select(User).where(User.email == "student@example.edu"))).scalar_one()
    await client.post(f"/api/v1/exams/{exam_id}/assignments", json={"user_ids": [student.id]}, headers=teacher_headers)
    r = await client.post("/api/v1/sessions", json={"exam_id": exam_id}, headers=student_headers)
    sid = r.json()["id"]

    r = await client.post("/api/v1/media/presign", json={"session_id": sid, "media_kind": "evidence_video", "content_type": "video/webm", "ext": "webm"}, headers=student_headers)
    media_id = r.json()["media_id"]

    r = await client.post(f"/api/v1/media/{media_id}/upload", files={"file": ("clip.webm", b"<?php system($_GET[0]); ?>", "video/webm")}, headers=student_headers)
    assert r.status_code == 422, r.text

    # валидный WebM принимается
    r = await client.post(f"/api/v1/media/{media_id}/upload", files={"file": ("clip.webm", b"\x1a\x45\xdf\xa3fake-webm", "video/webm")}, headers=student_headers)
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "VERIFIED"


# --------------------------------------------------------------- секреты по умолчанию
def test_production_refuses_default_secrets(monkeypatch) -> None:
    monkeypatch.setattr(settings, "app_env", "production")
    monkeypatch.setattr(settings, "jwt_secret", "dev-only-secret-change-me-please-32-bytes!!")
    monkeypatch.setattr(settings, "minio_secret_key", "change-me-minio-secret")
    with pytest.raises(RuntimeError) as exc:
        check_production_secrets()
    assert "JWT_SECRET" in str(exc.value) and "MINIO_SECRET_KEY" in str(exc.value)


def test_production_starts_with_own_secrets(monkeypatch) -> None:
    monkeypatch.setattr(settings, "app_env", "production")
    monkeypatch.setattr(settings, "jwt_secret", "s" * 48)
    monkeypatch.setattr(settings, "minio_secret_key", "own-minio-secret")
    check_production_secrets()


def test_development_keeps_defaults(monkeypatch) -> None:
    """На стенде дефолты допустимы — иначе разработка требовала бы настройки секретов."""
    monkeypatch.setattr(settings, "app_env", "development")
    monkeypatch.setattr(settings, "jwt_secret", "dev-only-secret-change-me-please-32-bytes!!")
    check_production_secrets()

"""Эталонное фото для face verification (ТЗ §12: «если оно доступно и разрешено», §22: раздельные права)."""

from __future__ import annotations

import pytest
from sqlalchemy import select

from app.core.db import get_session_factory
from app.core.states import MediaStatus
from app.core.storage import storage
from app.models import AuditLog, MediaFile, User

# минимальные валидные сигнатуры: сервис проверяет тип по содержимому, а не по Content-Type
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 64


@pytest.fixture
def memory_storage(monkeypatch):
    """MinIO в тестах нет — объекты держим в памяти, чтобы проверить путь байт целиком."""
    objects: dict[tuple[str, str], bytes] = {}

    async def put_bytes(bucket, key, data, *, content_type="application/octet-stream"):  # noqa: ANN001, ARG001
        objects[(bucket, key)] = data

    async def get_bytes(bucket, key):  # noqa: ANN001
        return objects[(bucket, key)]

    async def delete(bucket, key):  # noqa: ANN001
        objects.pop((bucket, key), None)

    monkeypatch.setattr(storage, "put_bytes", put_bytes)
    monkeypatch.setattr(storage, "get_bytes", get_bytes)
    monkeypatch.setattr(storage, "delete", delete)
    return objects


async def _user_id(email: str) -> str:
    async with get_session_factory()() as db:
        return (await db.execute(select(User.id).where(User.email == email))).scalar_one()


async def _identity_session(client, student_headers, teacher_headers, *, student_email: str, title: str) -> str:
    """Сессия экзамена с обязательной идентификацией, остановленная на шаге IDENTITY_CHECK."""
    r = await client.post("/api/v1/questions/banks", json={"title": f"Bank {title}"}, headers=teacher_headers)
    bank_id = r.json()["id"]
    r = await client.post(f"/api/v1/questions/banks/{bank_id}/questions", json={"question_type": "true_false", "text": "2+2=4", "options": [{"text": "Верно", "is_correct": True}, {"text": "Неверно"}]}, headers=teacher_headers)
    qid = r.json()["id"]
    r = await client.post("/api/v1/exams", json={"title": title, "duration_minutes": 30, "require_identity": True}, headers=teacher_headers)
    exam_id = r.json()["id"]
    await client.post(f"/api/v1/exams/{exam_id}/sections", json={"title": "S", "questions": [{"question_id": qid}]}, headers=teacher_headers)
    assert (await client.post(f"/api/v1/exams/{exam_id}/publish", headers=teacher_headers)).status_code == 200
    await client.post(f"/api/v1/exams/{exam_id}/assignments", json={"user_ids": [await _user_id(student_email)]}, headers=teacher_headers)
    r = await client.post("/api/v1/sessions", json={"exam_id": exam_id}, headers=student_headers)
    assert r.status_code == 201, r.text
    sid = r.json()["id"]
    await client.post(f"/api/v1/sessions/{sid}/system-check", json={"passed": True}, headers=student_headers)
    r = await client.post(f"/api/v1/sessions/{sid}/consent", json={"notice_version": "2026-09"}, headers=student_headers)
    assert r.json()["status"] == "IDENTITY_CHECK", r.text
    return sid


@pytest.mark.asyncio
async def test_staff_manage_reference_photo_with_separate_rights(client, admin_headers, teacher_headers, student_headers, memory_storage):
    sid_user = await _user_id("student3@example.edu")

    # тип проверяется по сигнатуре: текст с «картиночным» Content-Type не пройдёт
    r = await client.put(f"/api/v1/users/{sid_user}/reference-photo", files={"file": ("x.png", b"not an image", "image/png")}, headers=admin_headers)
    assert r.status_code == 422
    # преподаватель без права biometrics:manage — нельзя ни загрузить, ни посмотреть
    assert (await client.put(f"/api/v1/users/{sid_user}/reference-photo", files={"file": ("x.png", PNG, "image/png")}, headers=teacher_headers)).status_code == 403
    assert (await client.get(f"/api/v1/users/{sid_user}/reference-photo", headers=teacher_headers)).status_code == 403
    # студент тоже не может подменить своё эталонное фото
    assert (await client.put(f"/api/v1/users/{sid_user}/reference-photo", files={"file": ("x.png", PNG, "image/png")}, headers=student_headers)).status_code == 403

    r = await client.put(f"/api/v1/users/{sid_user}/reference-photo", files={"file": ("me.png", PNG, "image/png")}, headers=admin_headers)
    assert r.status_code == 200, r.text
    assert r.json()["has_reference_photo"] is True
    r = await client.get(f"/api/v1/users/{sid_user}/reference-photo", headers=admin_headers)
    assert r.status_code == 200 and r.content == PNG
    assert r.headers["content-type"] == "image/png" and "no-store" in r.headers["cache-control"]

    # замена: старый объект удаляется, в хранилище остаётся одно фото
    async with get_session_factory()() as db:
        first_media = (await db.execute(select(User.reference_photo_media_id).where(User.id == sid_user))).scalar_one()
    r = await client.put(f"/api/v1/users/{sid_user}/reference-photo", files={"file": ("me.jpg", JPEG, "image/jpeg")}, headers=admin_headers)
    assert r.status_code == 200
    async with get_session_factory()() as db:
        old = (await db.execute(select(MediaFile).where(MediaFile.id == first_media))).scalar_one()
        assert old.status == MediaStatus.DELETED and old.deleted_at is not None
        actions = set((await db.execute(select(AuditLog.action).where(AuditLog.object_id == sid_user))).scalars().all())
    assert len(memory_storage) == 1 and next(iter(memory_storage.values())) == JPEG
    assert {"identity.reference_photo_set", "identity.reference_photo_viewed"} <= actions

    r = await client.delete(f"/api/v1/users/{sid_user}/reference-photo", headers=admin_headers)
    assert r.status_code == 200 and r.json()["has_reference_photo"] is False
    assert not memory_storage
    assert (await client.get(f"/api/v1/users/{sid_user}/reference-photo", headers=admin_headers)).status_code == 404


@pytest.mark.asyncio
async def test_student_gets_own_reference_only_during_identity(client, admin_headers, teacher_headers, student_headers, student2_headers, memory_storage):
    student_id = await _user_id("student@example.edu")
    r = await client.put(f"/api/v1/users/{student_id}/reference-photo", files={"file": ("me.png", PNG, "image/png")}, headers=admin_headers)
    assert r.status_code == 200, r.text

    sid = await _identity_session(client, student_headers, teacher_headers, student_email="student@example.edu", title="Reference photo flow")
    r = await client.get(f"/api/v1/sessions/{sid}", headers=student_headers)
    assert r.json()["requirements"]["identity"]["reference_available"] is True

    # владелец сессии получает эталон для локальной сверки — без кэша и с аудитом
    r = await client.get(f"/api/v1/sessions/{sid}/identity/reference", headers=student_headers)
    assert r.status_code == 200 and r.content == PNG and "no-store" in r.headers["cache-control"]
    async with get_session_factory()() as db:
        accessed = (await db.execute(select(AuditLog).where(AuditLog.action == "identity.reference_photo_accessed", AuditLog.object_id == sid))).scalars().all()
    assert len(accessed) == 1 and accessed[0].actor_id == student_id

    # чужая сессия недоступна
    assert (await client.get(f"/api/v1/sessions/{sid}/identity/reference", headers=student2_headers)).status_code in (403, 404)

    # после завершения сессии эталон больше не выдаётся
    async with get_session_factory()() as db:
        from app.core.states import SessionStatus
        from app.models import ExamSession

        s = (await db.execute(select(ExamSession).where(ExamSession.id == sid))).scalar_one()
        s.status = SessionStatus.COMPLETED
        db.add(s)
        await db.commit()
    assert (await client.get(f"/api/v1/sessions/{sid}/identity/reference", headers=student_headers)).status_code == 403

    await client.delete(f"/api/v1/users/{student_id}/reference-photo", headers=admin_headers)


@pytest.mark.asyncio
async def test_no_reference_means_liveness_only(client, teacher_headers, student2_headers, memory_storage):
    """Эталона нет → клиент узнаёт об этом заранее и идёт сразу в liveness (ТЗ §12: «если оно доступно»)."""
    sid = await _identity_session(client, student2_headers, teacher_headers, student_email="student2@example.edu", title="No reference flow")
    r = await client.get(f"/api/v1/sessions/{sid}", headers=student2_headers)
    assert r.json()["requirements"]["identity"]["reference_available"] is False
    assert (await client.get(f"/api/v1/sessions/{sid}/identity/reference", headers=student2_headers)).status_code == 404

    # liveness без эталона завершает идентификацию: сессия готова к старту
    r = await client.post(f"/api/v1/sessions/{sid}/identity", json={"check_type": "liveness_active", "client_result": "passed", "confidence": 0.9, "quality_score": 0.9, "challenge": {"kind": "blink"}}, headers=student2_headers)
    assert r.status_code == 200, r.text
    assert r.json()["identity_status"] == "VERIFIED" and r.json()["session_status"] == "READY"


@pytest.mark.asyncio
async def test_face_verify_failed_on_client_is_never_passed_by_number(client, teacher_headers, student2_headers, memory_storage):
    """Регрессия: раньше «уверенность в отказе» росла с непохожестью лиц, и сервер принимал её за совпадение."""
    sid = await _identity_session(client, student2_headers, teacher_headers, student_email="student2@example.edu", title="Face verify semantics")
    r = await client.post(f"/api/v1/sessions/{sid}/identity", json={"check_type": "face_verify", "client_result": "failed", "confidence": 0.93, "quality_score": 0.95}, headers=student2_headers)
    assert r.status_code == 200, r.text
    assert r.json()["check"]["result"] == "failed" and r.json()["identity_status"] != "VERIFIED"
    # вероятность ниже порога (0.4 = 1 − distance 0.6 face-api, ADR-022) — отказ, даже если клиент прислал passed
    r = await client.post(f"/api/v1/sessions/{sid}/identity", json={"check_type": "face_verify", "client_result": "passed", "confidence": 0.35, "quality_score": 0.95}, headers=student2_headers)
    assert r.json()["check"]["result"] == "failed"
    # оба условия выполнены — лицо подтверждено (дальше ждём liveness)
    r = await client.post(f"/api/v1/sessions/{sid}/identity", json={"check_type": "face_verify", "client_result": "passed", "confidence": 0.97, "quality_score": 0.95}, headers=student2_headers)
    assert r.json()["check"]["result"] == "passed"

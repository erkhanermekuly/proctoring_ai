"""Проверка личности одним снимком (ТЗ §12, ADR-024): liveness passive по умолчанию, без задания «моргните»."""

from __future__ import annotations

import uuid

from sqlalchemy import select

from app.core.db import get_session_factory
from app.models import User


async def _session_awaiting_identity(client, teacher_headers, student_headers, student_email: str) -> str:
    """Опубликованный экзамен с проверкой личности, назначенный студенту; сессия доведена до шага identity."""
    title = f"Identity {uuid.uuid4().hex[:6]}"
    r = await client.post("/api/v1/exams", json={"title": title, "duration_minutes": 20}, headers=teacher_headers)
    assert r.status_code == 201, r.text
    exam_id = r.json()["id"]
    r = await client.post(f"/api/v1/exams/{exam_id}/questions", json={"question_type": "true_false", "text": "2+2=4", "options": [{"text": "Верно", "is_correct": True}, {"text": "Неверно"}]}, headers=teacher_headers)
    assert r.status_code in (200, 201), r.text
    assert (await client.post(f"/api/v1/exams/{exam_id}/publish", headers=teacher_headers)).status_code == 200
    async with get_session_factory()() as db:
        student = (await db.execute(select(User).where(User.email == student_email))).scalar_one()
    await client.post(f"/api/v1/exams/{exam_id}/assignments", json={"user_ids": [student.id]}, headers=teacher_headers)
    r = await client.post("/api/v1/sessions", json={"exam_id": exam_id}, headers=student_headers)
    assert r.status_code == 201, r.text
    sid = r.json()["id"]
    await client.post(f"/api/v1/sessions/{sid}/system-check", json={"passed": True}, headers=student_headers)
    await client.post(f"/api/v1/sessions/{sid}/consent", json={"notice_version": "2026-09", "scopes": ["camera", "mic", "screen"]}, headers=student_headers)
    return sid


async def test_system_templates_default_to_passive_liveness(client, admin_headers) -> None:
    """Системные шаблоны политик: liveness passive — активное задание не требуется по умолчанию."""
    r = await client.get("/api/v1/policies", headers=admin_headers)
    assert r.status_code == 200, r.text
    items = r.json()["items"] if isinstance(r.json(), dict) else r.json()
    templates = [p for p in items if p.get("is_template")]
    assert templates, "ожидались системные шаблоны из bootstrap"
    assert {p["identity"]["liveness"] for p in templates} == {"passive"}


async def test_passive_liveness_verifies_without_challenge(client, teacher_headers, student_headers) -> None:
    """Лицо в кадре — присутствие подтверждено; вместе со сверкой сессия становится READY без задания и второго шага."""
    sid = await _session_awaiting_identity(client, teacher_headers, student_headers, "student@example.edu")

    r = await client.post(f"/api/v1/sessions/{sid}/identity", json={"check_type": "face_verify", "confidence": 0.91, "quality_score": 0.9, "model_version": "face_api-0.22.2", "client_result": "passed"}, headers=student_headers)
    assert r.status_code == 200, r.text
    assert r.json()["check"]["result"] == "passed" and r.json()["identity_status"] == "RETRY"  # ждём присутствие

    r = await client.post(f"/api/v1/sessions/{sid}/identity", json={"check_type": "liveness_passive", "confidence": 0.95, "quality_score": 0.9, "model_version": "face_api-0.22.2", "client_result": "passed", "challenge": None}, headers=student_headers)
    assert r.status_code == 200, r.text
    assert r.json()["check"]["result"] == "passed"
    assert r.json()["identity_status"] == "VERIFIED" and r.json()["session_status"] == "READY"

    r = await client.post(f"/api/v1/sessions/{sid}/start", headers=student_headers)
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "IN_PROGRESS"


async def test_passive_liveness_without_face_is_retry_not_failure(client, teacher_headers, student2_headers) -> None:
    """Кадр без лица — просьба повторить, не провал и не нарушение (ТЗ §12)."""
    sid = await _session_awaiting_identity(client, teacher_headers, student2_headers, "student2@example.edu")
    r = await client.post(f"/api/v1/sessions/{sid}/identity", json={"check_type": "liveness_passive", "confidence": 0.0, "quality_score": 0.0, "client_result": "retry", "reason": "no_face"}, headers=student2_headers)
    assert r.status_code == 200, r.text
    assert r.json()["check"]["result"] == "retry"
    assert r.json()["identity_status"] == "RETRY"

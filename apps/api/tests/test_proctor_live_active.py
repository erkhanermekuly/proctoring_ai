"""Живая очередь проктора (ТЗ §9): по умолчанию видно только тех, кто сейчас сдаёт.

Назначенные, но не начавшие студенты наблюдения не требуют и раньше забивали список.
Их по-прежнему можно посмотреть явным фильтром статуса.
"""

from __future__ import annotations

import uuid

from sqlalchemy import select

from app.core.db import get_session_factory
from app.models import User


async def _publish_exam(client, teacher_headers) -> str:
    title = f"Live {uuid.uuid4().hex[:6]}"
    r = await client.post("/api/v1/exams", json={"title": title, "duration_minutes": 30, "require_identity": False}, headers=teacher_headers)
    assert r.status_code == 201, r.text
    exam_id = r.json()["id"]
    r = await client.post(f"/api/v1/exams/{exam_id}/questions", json={"question_type": "true_false", "text": "2+2=4", "options": [{"text": "Верно", "is_correct": True}, {"text": "Неверно"}]}, headers=teacher_headers)
    assert r.status_code in (200, 201), r.text
    assert (await client.post(f"/api/v1/exams/{exam_id}/publish", headers=teacher_headers)).status_code == 200
    return exam_id


async def _assign(client, teacher_headers, exam_id: str, email: str) -> str:
    async with get_session_factory()() as db:
        student = (await db.execute(select(User).where(User.email == email))).scalar_one()
    await client.post(f"/api/v1/exams/{exam_id}/assignments", json={"user_ids": [student.id]}, headers=teacher_headers)
    return student.id


async def _session_up_to_consent(client, student_headers, exam_id: str) -> str:
    """Сессия доведена до готовности, но экзамен не начат — статус READY."""
    r = await client.post("/api/v1/sessions", json={"exam_id": exam_id}, headers=student_headers)
    assert r.status_code == 201, r.text
    sid = r.json()["id"]
    await client.post(f"/api/v1/sessions/{sid}/system-check", json={"passed": True}, headers=student_headers)
    await client.post(f"/api/v1/sessions/{sid}/consent", json={"notice_version": "2026-09"}, headers=student_headers)
    return sid


async def test_live_shows_only_students_taking_the_exam(client, teacher_headers, student_headers, student2_headers, proctor_headers) -> None:
    exam_id = await _publish_exam(client, teacher_headers)
    await _assign(client, teacher_headers, exam_id, "student@example.edu")
    await _assign(client, teacher_headers, exam_id, "student2@example.edu")

    taking = await _session_up_to_consent(client, student_headers, exam_id)
    r = await client.post(f"/api/v1/sessions/{taking}/start", headers=student_headers)
    assert r.json()["status"] == "IN_PROGRESS", r.text

    waiting = await _session_up_to_consent(client, student2_headers, exam_id)

    r = await client.get(f"/api/v1/proctor/live?exam_id={exam_id}", headers=proctor_headers)
    assert r.status_code == 200, r.text
    body = r.json()
    ids = {p["session_id"] for p in body["participants"]}
    assert taking in ids, "сдающий студент должен быть в живой очереди"
    assert waiting not in ids, "назначенный, но не начавший в очереди наблюдения не нужен"
    assert body["total"] == 1


async def test_not_started_visible_by_explicit_status_filter(client, teacher_headers, student_headers, proctor_headers) -> None:
    """Явный фильтр статуса по-прежнему показывает тех, кто ещё не начал."""
    exam_id = await _publish_exam(client, teacher_headers)
    await _assign(client, teacher_headers, exam_id, "student@example.edu")
    waiting = await _session_up_to_consent(client, student_headers, exam_id)

    r = await client.get(f"/api/v1/proctor/live?exam_id={exam_id}", headers=proctor_headers)
    assert {p["session_id"] for p in r.json()["participants"]} == set()

    r = await client.get(f"/api/v1/proctor/live?exam_id={exam_id}&status=READY", headers=proctor_headers)
    assert r.status_code == 200, r.text
    assert waiting in {p["session_id"] for p in r.json()["participants"]}


async def test_completed_visible_only_with_include_completed(client, teacher_headers, student_headers, proctor_headers) -> None:
    """Завершивший экзамен уходит из живой очереди, но остаётся доступен по include_completed."""
    exam_id = await _publish_exam(client, teacher_headers)
    await _assign(client, teacher_headers, exam_id, "student@example.edu")
    sid = await _session_up_to_consent(client, student_headers, exam_id)
    await client.post(f"/api/v1/sessions/{sid}/start", headers=student_headers)
    r = await client.post(f"/api/v1/sessions/{sid}/submit", json={"confirm": True}, headers=student_headers)
    assert r.json()["status"] == "COMPLETED", r.text

    r = await client.get(f"/api/v1/proctor/live?exam_id={exam_id}", headers=proctor_headers)
    assert sid not in {p["session_id"] for p in r.json()["participants"]}

    r = await client.get(f"/api/v1/proctor/live?exam_id={exam_id}&include_completed=true", headers=proctor_headers)
    assert sid in {p["session_id"] for p in r.json()["participants"]}

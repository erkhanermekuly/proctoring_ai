"""Удаление экзамена и вопросов (ТЗ §8).

Удалить можно то, что не оставило следов. Экзамен с сессиями и вопрос с ответами студентов
удалять нельзя: это уничтожило бы результаты и доказательства — для них есть архив и деактивация.
"""

from __future__ import annotations

import uuid

from sqlalchemy import select

from app.core.db import get_session_factory
from app.models import User


async def _draft_exam(client, teacher_headers, *, with_question: bool = True) -> str:
    r = await client.post("/api/v1/exams", json={"title": f"Del {uuid.uuid4().hex[:6]}", "duration_minutes": 20, "require_identity": False}, headers=teacher_headers)
    assert r.status_code == 201, r.text
    exam_id = r.json()["id"]
    if with_question:
        r = await client.post(f"/api/v1/exams/{exam_id}/questions", json={"question_type": "true_false", "text": "2+2=4", "options": [{"text": "Верно", "is_correct": True}, {"text": "Неверно"}]}, headers=teacher_headers)
        assert r.status_code in (200, 201), r.text
    return exam_id


async def test_draft_exam_is_deleted_with_its_own_bank(client, teacher_headers) -> None:
    exam_id = await _draft_exam(client, teacher_headers)
    r = await client.get("/api/v1/questions/banks", headers=teacher_headers)
    own = [b for b in r.json() if b.get("exam_id") == exam_id]
    assert own, "у экзамена должен быть собственный банк вопросов"

    r = await client.delete(f"/api/v1/exams/{exam_id}", headers=teacher_headers)
    assert r.status_code == 200, r.text

    assert (await client.get(f"/api/v1/exams/{exam_id}", headers=teacher_headers)).status_code == 404
    r = await client.get("/api/v1/questions/banks", headers=teacher_headers)
    assert not [b for b in r.json() if b.get("exam_id") == exam_id], "собственный банк не должен остаться сиротой"


async def test_exam_with_sessions_cannot_be_deleted(client, teacher_headers, student_headers, start_exam_session) -> None:
    data = await start_exam_session(client, student_headers, teacher_headers, student_email="student@example.edu", title=f"Kept {uuid.uuid4().hex[:6]}")
    r = await client.delete(f"/api/v1/exams/{data['exam_id']}", headers=teacher_headers)
    assert r.status_code == 422, r.text
    assert "архив" in r.json()["error"]["message"].lower()
    # экзамен на месте, результаты не пострадали
    assert (await client.get(f"/api/v1/exams/{data['exam_id']}", headers=teacher_headers)).status_code == 200


async def test_student_cannot_delete_exam(client, teacher_headers, student_headers) -> None:
    exam_id = await _draft_exam(client, teacher_headers)
    assert (await client.delete(f"/api/v1/exams/{exam_id}", headers=student_headers)).status_code == 403
    assert (await client.get(f"/api/v1/exams/{exam_id}", headers=teacher_headers)).status_code == 200


async def test_unanswered_question_is_deleted_physically(client, teacher_headers) -> None:
    r = await client.post("/api/v1/questions/banks", json={"title": f"Bank {uuid.uuid4().hex[:6]}"}, headers=teacher_headers)
    bank_id = r.json()["id"]
    r = await client.post(f"/api/v1/questions/banks/{bank_id}/questions", json={"question_type": "true_false", "text": "Вопрос без ответов", "options": [{"text": "Да", "is_correct": True}, {"text": "Нет"}]}, headers=teacher_headers)
    qid = r.json()["id"]

    assert (await client.delete(f"/api/v1/questions/{qid}", headers=teacher_headers)).status_code == 200
    assert (await client.get(f"/api/v1/questions/{qid}", headers=teacher_headers)).status_code == 404


async def test_answered_question_is_only_deactivated(client, teacher_headers, student_headers, start_exam_session) -> None:
    """Ответы студентов каскадятся от вопроса, поэтому отвеченный вопрос физически не удаляется."""
    data = await start_exam_session(client, student_headers, teacher_headers, student_email="student@example.edu", title=f"Answered {uuid.uuid4().hex[:6]}")
    qid = data["question_id"]
    r = await client.patch(f"/api/v1/sessions/{data['session_id']}/answers", json={"answers": [{"question_id": qid, "answer": {"value": True}, "idempotency_key": uuid.uuid4().hex}]}, headers=student_headers)
    assert r.status_code == 200, r.text

    assert (await client.delete(f"/api/v1/questions/{qid}", headers=teacher_headers)).status_code == 200
    r = await client.get(f"/api/v1/questions/{qid}", headers=teacher_headers)
    assert r.status_code == 200, "вопрос с ответами должен остаться"
    assert r.json()["is_active"] is False

    async with get_session_factory()() as db:
        assert (await db.execute(select(User).where(User.email == "student@example.edu"))).scalar_one()

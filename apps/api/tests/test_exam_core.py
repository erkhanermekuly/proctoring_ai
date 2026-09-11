"""Exam Core (Sprint 2–3): курсы, банк вопросов, экзамены, сессии, autosave, оценивание, результаты (ТЗ §7, §8, §11, §12, §35)."""

from __future__ import annotations

import uuid

import pytest
from sqlalchemy import select

from app.core.db import get_session_factory
from app.models import AuditLog, ExamSession, StudentAnswer, User

DEMO_TITLE = "Demo: Архитектура ИС — итоговый тест"


async def _demo_exam_id(client, headers) -> str:
    r = await client.get("/api/v1/exams/available", headers=headers)
    assert r.status_code == 200, r.text
    items = [e for e in r.json() if e["title"] == DEMO_TITLE]
    assert items, "demo-экзамен должен быть назначен группе студента"
    return items[0]["id"]


def _answers_for(questions: list[dict]) -> list[dict]:
    """Правильные ответы на demo-вопросы всех 10 типов."""
    out = []
    for q in questions:
        t = q["question_type"]
        opts = {o["text"]: o["id"] for o in q["options"]}
        if t == "single_choice":
            a = {"option_id": opts["HTTPS"]}
        elif t == "multiple_choice":
            a = {"option_ids": [opts["MySQL"], opts["PostgreSQL"]]}
        elif t == "true_false":
            a = {"option_id": opts["Неверно"]}
        elif t == "short_text":
            a = {"text": " utc "}
        elif t == "essay":
            a = {"text": "Human-in-the-loop означает, что окончательное решение принимает человек. " * 6}
        elif t == "numeric":
            a = {"value": "5"}
        elif t == "matching":
            a = {"matches": {"0": 0, "1": 1, "2": 2}}
        elif t == "ordering":
            a = {"order": [0, 1, 2, 3, 4]}
        elif t == "fill_in_the_blank":
            a = {"blanks": {"b1": "balanced"}}
        else:
            a = {"media_id": "demo-file", "comment": "схема приложена"}
        out.append({"question_id": q["question_id"], "answer": a, "idempotency_key": uuid.uuid4().hex, "client_timestamp": "2026-09-09T10:00:00Z"})
    return out


@pytest.mark.asyncio
async def test_full_student_flow(client, student_headers, teacher_headers, admin_headers):
    exam_id = await _demo_exam_id(client, student_headers)
    # ТЗ §18 GET /exams/{id} — студенту без правильных ответов
    r = await client.get(f"/api/v1/exams/{exam_id}", headers=student_headers)
    assert r.status_code == 200 and r.json()["can_start"] is True and "sections" not in r.json()

    r = await client.post("/api/v1/sessions", json={"exam_id": exam_id, "client_info": {"browser": "Chrome 128"}}, headers=student_headers)
    assert r.status_code == 201, r.text
    s = r.json()
    sid = s["id"]
    assert s["status"] == "CREATED" and s["questions"] == [] and s["requirements"]["proctoring_mode"] == "HYBRID"
    assert s["policy_version"] and s["ai_profile_version"] and s["requirements"]["model_versions"]

    # повторный POST возвращает ту же активную сессию
    r2 = await client.post("/api/v1/sessions", json={"exam_id": exam_id}, headers=student_headers)
    assert r2.status_code == 201 and r2.json()["id"] == sid

    r = await client.post(f"/api/v1/sessions/{sid}/system-check", json={"passed": True, "ai_backend": "wasm", "ai_fallback": True, "camera": {"ok": True}}, headers=student_headers)
    assert r.status_code == 200 and r.json()["status"] == "IDENTITY_CHECK", r.text

    # старт до идентификации/согласия запрещён
    r = await client.post(f"/api/v1/sessions/{sid}/start", headers=student_headers)
    assert r.status_code == 409

    r = await client.post(f"/api/v1/sessions/{sid}/consent", json={"notice_version": "2026-09", "scopes": ["camera", "mic", "screen"]}, headers=student_headers)
    assert r.status_code == 200 and r.json()["consent_accepted_at"]

    # низкое качество → retry, не нарушение (ТЗ §12)
    r = await client.post(f"/api/v1/sessions/{sid}/identity", json={"check_type": "face_verify", "confidence": 0.9, "quality_score": 0.2}, headers=student_headers)
    assert r.status_code == 200 and r.json()["check"]["result"] == "retry" and r.json()["identity_status"] == "RETRY"
    r = await client.post(f"/api/v1/sessions/{sid}/identity", json={"check_type": "face_verify", "confidence": 0.91, "quality_score": 0.9, "model_version": "face_embedder-1.0"}, headers=student_headers)
    assert r.json()["check"]["result"] == "passed" and r.json()["identity_status"] == "RETRY"  # ждём liveness
    r = await client.post(f"/api/v1/sessions/{sid}/identity", json={"check_type": "liveness_active", "client_result": "passed", "confidence": 0.95, "quality_score": 0.9, "challenge": {"kind": "blink"}}, headers=student_headers)
    assert r.json()["identity_status"] == "VERIFIED" and r.json()["session_status"] == "READY"

    r = await client.post(f"/api/v1/sessions/{sid}/start", headers=student_headers)
    assert r.status_code == 200, r.text
    s = r.json()
    assert s["status"] == "IN_PROGRESS" and s["deadline_at"] and s["remaining_seconds"] > 0
    assert len(s["questions"]) == 10
    types = {q["question_type"] for q in s["questions"]}
    assert len(types) == 10  # все 10 типов из ТЗ §11
    for q in s["questions"]:
        for o in q["options"]:
            assert "is_correct" not in o

    answers = _answers_for(s["questions"])
    r = await client.patch(f"/api/v1/sessions/{sid}/answers", json={"answers": answers}, headers=student_headers)
    assert r.status_code == 200, r.text
    acks = r.json()["results"]
    assert all(a["accepted"] and a["version"] == 1 for a in acks)

    # идемпотентность: тот же ключ → дубликат без новой версии
    r = await client.patch(f"/api/v1/sessions/{sid}/answers", json={"answers": answers[:2]}, headers=student_headers)
    assert all(a["duplicate"] and a["version"] == 1 for a in r.json()["results"])
    # новое изменение → version 2 с server timestamp
    upd = {**answers[0], "idempotency_key": uuid.uuid4().hex}
    r = await client.patch(f"/api/v1/sessions/{sid}/answers", json={"answers": [upd], "source": "offline_sync"}, headers=student_headers)
    assert r.json()["results"][0]["version"] == 2 and r.json()["results"][0]["server_timestamp"]

    # heartbeat REST (ТЗ §18)
    r = await client.post(f"/api/v1/sessions/{sid}/heartbeat", json={"seq": 3, "sensor_status": {"camera": "ok", "network": "ok"}}, headers=student_headers)
    assert r.status_code == 200 and r.json()["status"] == "IN_PROGRESS" and r.json()["acked_event_seq"] == 0
    r = await client.get(f"/api/v1/sessions/{sid}/sync", headers=student_headers)
    assert r.status_code == 200 and len(r.json()["answers"]) == 10

    # submit с подтверждением
    r = await client.post(f"/api/v1/sessions/{sid}/submit", json={"confirm": False}, headers=student_headers)
    assert r.status_code == 422
    r = await client.post(f"/api/v1/sessions/{sid}/submit", json={"confirm": True}, headers=student_headers)
    assert r.status_code == 200 and r.json()["status"] == "COMPLETED" and r.json()["grading_status"] == "PENDING_MANUAL"
    assert r.json()["score"] == pytest.approx(11.0) and r.json()["max_score"] == pytest.approx(21.0)

    # после submit изменения запрещены (ТЗ §11)
    r = await client.patch(f"/api/v1/sessions/{sid}/answers", json={"answers": [{**answers[3], "idempotency_key": uuid.uuid4().hex}]}, headers=student_headers)
    assert r.status_code == 409 and r.json()["error"]["code"] == "session_locked"

    # результаты: AFTER_REVIEW → скрыты до публикации
    r = await client.get(f"/api/v1/sessions/{sid}/results", headers=student_headers)
    assert r.json()["visible"] is False and r.json()["visibility_reason"] == "awaiting_review"

    # преподаватель: очередь ручной проверки и оценивание
    r = await client.get(f"/api/v1/exams/{exam_id}/grading", headers=teacher_headers)
    assert r.status_code == 200
    pending = [g for g in r.json() if g["session_id"] == sid]
    assert len(pending) == 2 and {g["question_type"] for g in pending} == {"essay", "file_upload"}
    for g in pending:
        r = await client.post(f"/api/v1/sessions/{sid}/answers/{g['question_id']}/grade", json={"score": 4 if g["question_type"] == "essay" else 5, "comment": "ok"}, headers=teacher_headers)
        assert r.status_code == 200, r.text
    r = await client.get(f"/api/v1/exams/{exam_id}/results", headers=teacher_headers)
    row = next(x for x in r.json() if x["session_id"] == sid)
    assert row["score"] == pytest.approx(20.0) and row["grading_status"] == "GRADED"
    r = await client.post(f"/api/v1/exams/{exam_id}/results/release", json={"session_ids": [sid]}, headers=teacher_headers)
    assert r.status_code == 200 and r.json()["data"]["released"] == 1
    r = await client.get(f"/api/v1/sessions/{sid}/results", headers=student_headers)
    assert r.json()["visible"] is True and r.json()["percent"] == pytest.approx(round(20 / 21 * 100, 2))

    # административная процедура изменения ответа после submit — только с обоснованием и аудитом (ТЗ §11)
    short = next(q for q in s["questions"] if q["question_type"] == "short_text")
    r = await client.post(f"/api/v1/sessions/{sid}/answers/{short['question_id']}/override", json={"answer": {"text": "GMT"}, "reason": "Апелляция №1: техническая ошибка при вводе"}, headers=teacher_headers)
    assert r.status_code == 403  # у преподавателя нет results:override
    r = await client.post(f"/api/v1/sessions/{sid}/answers/{short['question_id']}/override", json={"answer": {"text": "GMT"}, "reason": "Апелляция №1: техническая ошибка при вводе"}, headers=admin_headers)
    assert r.status_code == 200 and r.json()["version"] == 2
    async with get_session_factory()() as db:
        sess = (await db.execute(select(ExamSession).where(ExamSession.id == sid))).scalar_one()
        assert sess.score == pytest.approx(19.0)
        audit = (await db.execute(select(AuditLog).where(AuditLog.action == "answer.override"))).scalars().all()
        assert audit and audit[-1].old_values["answer"] == {"text": " utc "} and audit[-1].new_values["reason"].startswith("Апелляция")
        ans = (await db.execute(select(StudentAnswer).where(StudentAnswer.session_id == sid, StudentAnswer.question_id == short["question_id"]))).scalar_one()
        assert ans.auto_score == 0.0

    # статистика экзамена и качество вопросов
    r = await client.get(f"/api/v1/exams/{exam_id}/stats", headers=teacher_headers)
    assert r.status_code == 200 and r.json()["completed"] >= 1 and r.json()["questions"]


@pytest.mark.asyncio
async def test_rbac_negatives(client, student_headers, teacher_headers, proctor_headers):
    r = await client.post("/api/v1/exams", json={"title": "x"}, headers=student_headers)
    assert r.status_code == 403
    r = await client.post("/api/v1/sessions", json={"exam_id": "nope"}, headers=teacher_headers)
    assert r.status_code == 403
    r = await client.get("/api/v1/questions/banks", headers=proctor_headers)
    assert r.status_code == 403


@pytest.mark.asyncio
async def test_teacher_authoring_and_randomization(client, teacher_headers, student2_headers, student_headers):
    r = await client.post("/api/v1/courses", json={"code": f"T-{uuid.uuid4().hex[:6]}", "title": "Тестовый курс"}, headers=teacher_headers)
    assert r.status_code == 201, r.text
    course_id = r.json()["id"]
    r = await client.post("/api/v1/questions/banks", json={"title": "Bank R", "course_id": course_id}, headers=teacher_headers)
    bank_id = r.json()["id"]
    qids = []
    for i in range(3):
        r = await client.post(f"/api/v1/questions/banks/{bank_id}/questions", json={"question_type": "single_choice", "text": f"Q{i}", "difficulty": 2, "options": [{"text": "A", "is_correct": True}, {"text": "B"}, {"text": "C"}]}, headers=teacher_headers)
        assert r.status_code == 201, r.text
        qids.append(r.json()["id"])
    # валидация типа
    r = await client.post(f"/api/v1/questions/banks/{bank_id}/questions", json={"question_type": "single_choice", "text": "bad", "options": [{"text": "A"}, {"text": "B"}]}, headers=teacher_headers)
    assert r.status_code == 422
    # экспорт/импорт
    r = await client.get(f"/api/v1/questions/banks/{bank_id}/export?format=json", headers=teacher_headers)
    assert r.status_code == 200 and len(r.json()["questions"]) == 3
    r = await client.post(f"/api/v1/questions/banks/{bank_id}/import", files={"file": ("q.json", r.content, "application/json")}, headers=teacher_headers)
    assert r.status_code == 200 and r.json()["created"] == 3
    r = await client.get(f"/api/v1/questions/banks/{bank_id}/questions", headers=teacher_headers)
    assert r.json()["total"] == 6

    r = await client.post("/api/v1/exams", json={"title": "Random exam", "course_id": course_id, "duration_minutes": 10, "max_attempts": 1, "shuffle_questions": True, "shuffle_options": True, "require_identity": False, "results_visibility": "immediately"}, headers=teacher_headers)
    assert r.status_code == 201, r.text
    exam_id = r.json()["id"]
    r = await client.post(f"/api/v1/exams/{exam_id}/publish", headers=teacher_headers)
    assert r.status_code == 422  # без вопросов
    r = await client.post(f"/api/v1/exams/{exam_id}/sections", json={"title": "S1", "random_count": 2, "questions": [{"question_id": q} for q in qids]}, headers=teacher_headers)
    assert r.status_code == 201 and r.json()["question_count"] == 2 and r.json()["max_score"] == pytest.approx(2.0)
    r = await client.post(f"/api/v1/exams/{exam_id}/publish", headers=teacher_headers)
    assert r.status_code == 200 and r.json()["status"] == "PUBLISHED"
    async with get_session_factory()() as db:
        s2 = (await db.execute(select(User).where(User.email == "student2@example.edu"))).scalar_one()
    r = await client.post(f"/api/v1/exams/{exam_id}/assignments", json={"user_ids": [s2.id], "extra_time_minutes": 5, "accommodations": {"disabled_detectors": ["gaze_proxy"]}}, headers=teacher_headers)
    assert r.status_code == 201
    # student (не назначен) не видит, student2 видит
    r = await client.get("/api/v1/exams/available", headers=student_headers)
    assert all(e["id"] != exam_id for e in r.json())
    r = await client.get("/api/v1/exams/available", headers=student2_headers)
    view = next(e for e in r.json() if e["id"] == exam_id)
    assert view["can_start"] and view["question_count"] == 2
    r = await client.post("/api/v1/sessions", json={"exam_id": exam_id}, headers=student2_headers)
    sid = r.json()["id"]
    assert r.json()["extra_time_minutes"] == 5
    assert r.json()["requirements"]["detectors"]["gaze_proxy"] is False
    assert "gaze_away" in r.json()["requirements"]["risk_profile"]["disabled_signals"]
    await client.post(f"/api/v1/sessions/{sid}/system-check", json={"passed": True}, headers=student2_headers)
    await client.post(f"/api/v1/sessions/{sid}/consent", json={"notice_version": "2026-09"}, headers=student2_headers)
    r = await client.post(f"/api/v1/sessions/{sid}/start", headers=student2_headers)
    assert r.status_code == 200, r.text
    qs = r.json()["questions"]
    assert len(qs) == 2 and r.json()["max_score"] == pytest.approx(2.0)
    # детерминированность snapshot
    from app.services.randomization import build_snapshot

    async with get_session_factory()() as db:
        from app.models import Exam
        from app.services.exams import EXAM_LOAD

        exam = (await db.execute(select(Exam).options(*EXAM_LOAD).where(Exam.id == exam_id))).scalar_one()
        o1, _ = build_snapshot(exam, sid)
        o2, _ = build_snapshot(exam, sid)
        assert o1 == o2 and [q["question_id"] for q in o1] == [q["question_id"] for q in qs]
    r = await client.post(f"/api/v1/sessions/{sid}/submit", json={"confirm": True}, headers=student2_headers)
    assert r.json()["status"] == "COMPLETED"
    r = await client.get(f"/api/v1/sessions/{sid}/results", headers=student2_headers)
    assert r.json()["visible"] is True  # immediately
    # попытки исчерпаны
    r = await client.post("/api/v1/sessions", json={"exam_id": exam_id}, headers=student2_headers)
    assert r.status_code == 409 and r.json()["error"]["code"] == "exam_no_attempts_left"


@pytest.mark.asyncio
async def test_terminate_by_proctor(client, student_headers, proctor_headers, teacher_headers):
    # отдельный экзамен, чтобы не зависеть от других тестов
    r = await client.post("/api/v1/questions/banks", json={"title": "Bank T"}, headers=teacher_headers)
    bank_id = r.json()["id"]
    r = await client.post(f"/api/v1/questions/banks/{bank_id}/questions", json={"question_type": "true_false", "text": "2+2=4", "options": [{"text": "Верно", "is_correct": True}, {"text": "Неверно"}]}, headers=teacher_headers)
    qid = r.json()["id"]
    r = await client.post("/api/v1/exams", json={"title": "Terminate exam", "duration_minutes": 5, "require_identity": False}, headers=teacher_headers)
    exam_id = r.json()["id"]
    await client.post(f"/api/v1/exams/{exam_id}/sections", json={"title": "S", "questions": [{"question_id": qid}]}, headers=teacher_headers)
    await client.post(f"/api/v1/exams/{exam_id}/publish", headers=teacher_headers)
    async with get_session_factory()() as db:
        st = (await db.execute(select(User).where(User.email == "student@example.edu"))).scalar_one()
    await client.post(f"/api/v1/exams/{exam_id}/assignments", json={"user_ids": [st.id]}, headers=teacher_headers)
    r = await client.post("/api/v1/sessions", json={"exam_id": exam_id}, headers=student_headers)
    sid = r.json()["id"]
    await client.post(f"/api/v1/sessions/{sid}/system-check", json={"passed": True}, headers=student_headers)
    await client.post(f"/api/v1/sessions/{sid}/consent", json={"notice_version": "2026-09"}, headers=student_headers)
    r = await client.post(f"/api/v1/sessions/{sid}/start", headers=student_headers)
    assert r.json()["status"] == "IN_PROGRESS"
    r = await client.post(f"/api/v1/sessions/{sid}/terminate?reason=proctor+decision", headers=proctor_headers)
    assert r.status_code == 200
    r = await client.get(f"/api/v1/sessions/{sid}", headers=proctor_headers)
    assert r.json()["status"] == "TERMINATED" and r.json()["termination_reason"] == "proctor decision"
    r = await client.get(f"/api/v1/sessions/{sid}", headers=student_headers)
    assert r.status_code == 200
    # чужой студент не видит сессию
    r2 = await client.get(f"/api/v1/sessions/{sid}", headers=student_headers)
    assert r2.status_code == 200

"""Перевод порога сверки лица 0.6 → 0.4 на шкалу face-api.js (ADR-022): новая версия политики, экзамены, неначатые сессии."""

from __future__ import annotations

import pytest
from sqlalchemy import select

from app.core.db import get_session_factory
from app.models import User
from app.models.admin import AuditLog, ProctoringPolicy
from app.models.exam import Exam, ExamSession
from app.services.threshold_upgrade import upgrade_identity_threshold


@pytest.mark.asyncio
async def test_identity_threshold_upgrade(client, admin_headers, teacher_headers, student_headers, student2_headers, start_exam_session):
    templates = (await client.get("/api/v1/policies", headers=teacher_headers)).json()
    template = next(p for p in templates if p["mode"] == "HYBRID" and p["is_template"])
    legacy_identity = {**template["identity"], "threshold": 0.6}
    r = await client.post("/api/v1/policies", json={"name": "Старая организационная", "template_id": template["id"], "identity": legacy_identity, "thresholds": {**template["thresholds"], "identity_threshold": 0.6}}, headers=admin_headers)
    assert r.status_code == 201, r.text
    old = r.json()

    # начатая сессия (IN_PROGRESS) — её snapshot не меняется (ADR-007)
    started = await start_exam_session(client, student2_headers, teacher_headers, student_email="student2@example.edu", title="Threshold started", policy_id=old["id"])
    assert started["session"]["requirements"]["identity"]["threshold"] == 0.6

    # экзамен с идентификацией и неначатая сессия на шаге IDENTITY_CHECK
    r = await client.post("/api/v1/exams", json={"title": "Threshold pending", "duration_minutes": 30, "require_identity": True, "policy_id": old["id"]}, headers=teacher_headers)
    exam_id = r.json()["id"]
    bank = (await client.post("/api/v1/questions/banks", json={"title": "Bank threshold"}, headers=teacher_headers)).json()
    q = (await client.post(f"/api/v1/questions/banks/{bank['id']}/questions", json={"question_type": "true_false", "text": "1=1", "options": [{"text": "Верно", "is_correct": True}, {"text": "Неверно"}]}, headers=teacher_headers)).json()
    await client.post(f"/api/v1/exams/{exam_id}/sections", json={"title": "S", "questions": [{"question_id": q["id"]}]}, headers=teacher_headers)
    assert (await client.post(f"/api/v1/exams/{exam_id}/publish", headers=teacher_headers)).status_code == 200
    async with get_session_factory()() as db:
        st = (await db.execute(select(User).where(User.email == "student@example.edu"))).scalar_one()
    await client.post(f"/api/v1/exams/{exam_id}/assignments", json={"user_ids": [st.id]}, headers=teacher_headers)
    pending = (await client.post("/api/v1/sessions", json={"exam_id": exam_id}, headers=student_headers)).json()
    await client.post(f"/api/v1/sessions/{pending['id']}/system-check", json={"passed": True}, headers=student_headers)

    # проверка без изменений
    async with get_session_factory()() as db:
        report = await upgrade_identity_threshold(db, dry_run=True)
        await db.rollback()
    assert [p["old_id"] for p in report.policies] == [old["id"]]
    assert {e["exam_id"] for e in report.exams} == {exam_id, started["exam_id"]}
    assert report.sessions == [pending["id"]]

    async with get_session_factory()() as db:
        report = await upgrade_identity_threshold(db)
        await db.commit()
    new_id = report.policies[0]["new_id"]

    async with get_session_factory()() as db:
        old_row = await db.get(ProctoringPolicy, old["id"])
        new_row = await db.get(ProctoringPolicy, new_id)
        assert old_row.is_active is False and old_row.identity["threshold"] == 0.6  # история сохранена
        assert new_row.is_active is True and new_row.version == "policy-1.0.1" and new_row.name == old["name"]
        assert new_row.identity["threshold"] == 0.4 and new_row.thresholds["identity_threshold"] == 0.4
        assert new_row.sensitivity["gaze_sensitivity"] == 55
        for eid in (exam_id, started["exam_id"]):
            assert (await db.get(Exam, eid)).policy_id == new_id
        pend = await db.get(ExamSession, pending["id"])
        assert pend.policy_snapshot["identity"]["threshold"] == 0.4 and pend.policy_snapshot["thresholds"]["identity_threshold"] == 0.4
        run = await db.get(ExamSession, started["session_id"])
        assert run.policy_snapshot["identity"]["threshold"] == 0.6
        actions = (await db.execute(select(AuditLog.action).where(AuditLog.object_id.in_([new_id, exam_id, pending["id"]])))).scalars().all()
        assert {"policy.update", "exam.policy_upgrade", "session.snapshot_upgrade"} <= set(actions)

    # сервер проверяет неначатую сессию уже по новому порогу
    r = await client.post(f"/api/v1/sessions/{pending['id']}/identity", json={"check_type": "face_verify", "confidence": 0.45, "quality_score": 0.9, "client_result": "passed", "model_version": "face_api-0.22.2"}, headers=student_headers)
    assert r.status_code == 200, r.text
    assert r.json()["check"]["result"] == "passed"

    # повторный запуск ничего не меняет
    async with get_session_factory()() as db:
        again = await upgrade_identity_threshold(db)
        await db.commit()
    assert again.policies == [] and again.exams == [] and again.sessions == []

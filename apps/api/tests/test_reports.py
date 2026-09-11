"""Отчёты и экспорт (ТЗ §8, §18, §37): сессия/экзамен/research, права студента, аудит экспорта."""

from __future__ import annotations

import uuid
from datetime import timedelta

import pytest
from sqlalchemy import select

from app.bootstrap import DEMO_PASSWORD
from app.core.db import get_session_factory
from app.core.time import utcnow
from app.models import User


async def _start_session(client, student_headers, teacher_headers, *, student_email: str, title: str):
    r = await client.post("/api/v1/questions/banks", json={"title": f"Bank {title}"}, headers=teacher_headers)
    bank_id = r.json()["id"]
    r = await client.post(f"/api/v1/questions/banks/{bank_id}/questions", json={"question_type": "true_false", "text": "2+2=4", "options": [{"text": "Верно", "is_correct": True}, {"text": "Неверно"}]}, headers=teacher_headers)
    qid = r.json()["id"]
    r = await client.post("/api/v1/exams", json={"title": title, "duration_minutes": 30, "require_identity": False, "pass_score_percent": 50}, headers=teacher_headers)
    assert r.status_code == 201, r.text
    exam_id = r.json()["id"]
    await client.post(f"/api/v1/exams/{exam_id}/sections", json={"title": "S", "questions": [{"question_id": qid}]}, headers=teacher_headers)
    assert (await client.post(f"/api/v1/exams/{exam_id}/publish", headers=teacher_headers)).status_code == 200
    async with get_session_factory()() as db:
        st = (await db.execute(select(User).where(User.email == student_email))).scalar_one()
    await client.post(f"/api/v1/exams/{exam_id}/assignments", json={"user_ids": [st.id]}, headers=teacher_headers)
    r = await client.post("/api/v1/sessions", json={"exam_id": exam_id}, headers=student_headers)
    assert r.status_code == 201, r.text
    sid = r.json()["id"]
    await client.post(f"/api/v1/sessions/{sid}/system-check", json={"passed": True}, headers=student_headers)
    await client.post(f"/api/v1/sessions/{sid}/consent", json={"notice_version": "2026-09"}, headers=student_headers)
    r = await client.post(f"/api/v1/sessions/{sid}/start", headers=student_headers)
    assert r.json()["status"] == "IN_PROGRESS", r.text
    return exam_id, sid, qid


def _ev(event_type, start, end, seq, conf=0.9, quality=0.9, source="client_ai"):
    now = utcnow()
    return {"client_event_id": uuid.uuid4().hex, "seq": seq, "event_type": event_type, "source": source, "model_version": "test-1.0", "confidence": conf, "quality_score": quality, "started_at": (now + timedelta(seconds=start)).isoformat(), "ended_at": (now + timedelta(seconds=end)).isoformat(), "payload": {}}


@pytest.mark.asyncio
async def test_reports_session_exam_research(client, login, auth_header, teacher_headers, proctor_headers, student_headers, admin_headers):
    s3 = auth_header((await login(client, "student3@example.edu", DEMO_PASSWORD))["access_token"])
    exam_id, sid, qid = await _start_session(client, s3, teacher_headers, student_email="student3@example.edu", title="Report exam")
    r = await client.post(f"/api/v1/sessions/{sid}/events", json={"events": [_ev("PHONE_DETECTED", -8, -5, 1, conf=0.95), _ev("CAMERA_LOST", -4, -2, 2, source="client_sensor")]}, headers=s3)
    assert r.status_code == 200 and r.json()["incidents_created"] >= 1
    r = await client.get(f"/api/v1/sessions/{sid}/incidents", headers=proctor_headers)
    phone = next(i for i in r.json() if i["incident_type"] == "PHONE_DETECTED")
    assert (await client.patch(f"/api/v1/incidents/{phone['id']}/review", json={"decision": "CONFIRMED", "comment": "телефон"}, headers=proctor_headers)).status_code == 200
    r = await client.get(f"/api/v1/sessions/{sid}", headers=s3)
    opt = next(o for o in r.json()["questions"][0]["options"] if o["text"] == "Верно")
    await client.patch(f"/api/v1/sessions/{sid}/answers", json={"answers": [{"question_id": qid, "answer": {"option_id": opt["id"]}, "idempotency_key": uuid.uuid4().hex, "client_timestamp": utcnow().isoformat()}]}, headers=s3)
    r = await client.post(f"/api/v1/sessions/{sid}/submit", json={"confirm": True}, headers=s3)
    assert r.json()["status"] == "COMPLETED"

    # отчёт по сессии: сотрудник — полный
    r = await client.get(f"/api/v1/reports/sessions/{sid}", headers=teacher_headers)
    assert r.status_code == 200, r.text
    rep = r.json()
    assert rep["student"]["full_name"] and rep["exam"]["title"] == "Report exam" and rep["session"]["status"] == "COMPLETED"
    assert rep["score"]["percent"] == 100.0 and rep["score"]["passed"] is True and rep["questions"][0]["answered"]
    assert rep["incident_summary"]["confirmed"] == 1 and rep["incidents"][0]["decision"] == "CONFIRMED" and rep["incidents"][0]["factors"]
    assert rep["technical"]["count"] >= 1 and all(i["incident_type"] != "PHONE_DETECTED" for i in rep["technical"]["incidents"])
    assert rep["versions"]["policy_version"] and rep["versions"]["ai_profile_version"] and rep["risk"]["peak_score"] is not None and "evidence" in rep
    assert any("Единичный AI-сигнал" in n for n in rep["notes"])
    # студент — только свой, без evidence и факторов; чужой студент — 403
    r = await client.get(f"/api/v1/reports/sessions/{sid}", headers=s3)
    assert r.status_code == 200 and r.json().get("evidence") is None and r.json()["incidents"][0].get("factors") is None and r.json()["risk"]["top_factors"] is None
    assert (await client.get(f"/api/v1/reports/sessions/{sid}", headers=student_headers)).status_code == 403
    assert (await client.get(f"/api/v1/reports/sessions/{sid}/export", headers=s3)).status_code == 403

    r = await client.get(f"/api/v1/reports/sessions/{sid}/export?format=html", headers=teacher_headers)
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/html") and "attachment" in r.headers["content-disposition"] and "Report exam" in r.text
    r = await client.get(f"/api/v1/reports/sessions/{sid}/export?format=json", headers=teacher_headers)
    assert r.status_code == 200 and r.json()["report_type"] == "session"

    # отчёт по экзамену + экспорт csv/xlsx/json + качество вопросов + research
    r = await client.get(f"/api/v1/reports/exams/{exam_id}", headers=teacher_headers)
    assert r.status_code == 200, r.text
    ex = r.json()
    assert ex["participants"]["completed"] == 1 and ex["scores"]["mean"] == 100.0 and ex["incidents"]["confirmed"] == 1 and ex["sessions"][0]["student"] and ex["risk_distribution"]
    r = await client.get(f"/api/v1/reports/exams/{exam_id}/export?format=csv", headers=teacher_headers)
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/csv") and "session_id" in r.text and sid in r.text
    r = await client.get(f"/api/v1/reports/exams/{exam_id}/export?format=xlsx", headers=teacher_headers)
    assert r.status_code == 200 and r.content[:2] == b"PK"
    r = await client.get(f"/api/v1/reports/exams/{exam_id}/export?format=json", headers=admin_headers)
    assert r.status_code == 200 and r.json()["report_type"] == "exam"
    assert (await client.get(f"/api/v1/reports/exams/{exam_id}/export?format=pdf", headers=teacher_headers)).status_code == 422
    assert (await client.get(f"/api/v1/reports/exams/{exam_id}", headers=student_headers)).status_code == 403
    r = await client.get(f"/api/v1/reports/exams/{exam_id}/questions", headers=teacher_headers)
    assert r.status_code == 200 and r.json()[0]["attempts"] == 1 and r.json()[0]["mean_ratio"] == 1.0 and r.json()[0]["flag"] == "too_easy"
    r = await client.get(f"/api/v1/reports/research/{exam_id}", headers=teacher_headers)
    assert r.status_code == 200, r.text
    rs = r.json()
    assert rs["per_detector"]["PHONE_DETECTED"]["tp"] == 1 and rs["overall"]["precision"] == 1.0 and rs["agreement_ai_human"]["reviewed"] == 1
    r = await client.get("/api/v1/audit?action=reports.export", headers=admin_headers)
    assert r.json()["total"] >= 5 and r.json()["items"][0]["details"]["format"]

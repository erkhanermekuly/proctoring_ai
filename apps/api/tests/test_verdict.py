"""Авто-вердикт OpenProctorAI и решение человека «Засчитать»/«Аннулировать» (ADR-022).

Чистые тесты — порт OpenProctorAI backend/tests/test_ai_analyzer.py (пороги вердикта, ai_summary, type_counts);
API-тесты — пересчёт при submit/review, override с правами и аудитом, студент видит только annulled.
"""

from __future__ import annotations

import pytest
from sqlalchemy import select

from app.core.db import get_session_factory
from app.models import AuditLog, Exam, ExamSession
from app.services import verdict as verdict_module
from app.services.openproctor import SUSPICIOUS_THRESHOLD, VIOLATION_THRESHOLD, ScoredEvent, verdict_for


def _violations(n: int, event_type: str = "TAB_HIDDEN", severity: int = 2) -> list[ScoredEvent]:
    return [ScoredEvent(event_type=event_type, severity_score=severity) for _ in range(n)]


# ----------------------------------------------------------------- порог вердикта (TestVerdictThresholds)
def test_no_violations_high_score_verdict_passed():
    res = verdict_for([], score=10, max_score=10)
    assert res.verdict == "passed" and res.total_violations == 0 and res.score_percent == 100


def test_no_violations_zero_score_verdict_failed():
    res = verdict_for([], score=None, max_score=0)  # нет вопросов → процент 0 < 70
    assert res.verdict == "failed" and res.score_percent == 0


def test_low_severity_verdict_suspicious():
    assert verdict_for(_violations(1, severity=SUSPICIOUS_THRESHOLD), score=10, max_score=10).verdict == "suspicious"


def test_medium_severity_verdict_warning():
    severity = (SUSPICIOUS_THRESHOLD + VIOLATION_THRESHOLD) // 2 + 1
    assert verdict_for(_violations(1, severity=severity), score=10, max_score=10).verdict == "warning"


def test_high_severity_verdict_violation():
    assert verdict_for(_violations(1, severity=VIOLATION_THRESHOLD + 1), score=10, max_score=10).verdict == "violation"


def test_zero_severity_falls_back_to_count():
    # все severity нулевые → effective = n·2 (OpenProctorAI: «unscored violations»)
    res = verdict_for(_violations(3, severity=0), score=10, max_score=10)
    assert res.effective_severity == 6 and res.verdict == "warning"


# ------------------------------------------------------------------------- ai_summary (TestSessionStatusUpdate)
def test_ai_summary_contents():
    res = verdict_for(_violations(3, "GAZE_AWAY", 1), score=5, max_score=10)
    summary = res.summary()
    assert summary["total_violations"] == 3 and summary["total_severity"] == 3 and "GAZE_AWAY" in summary["violation_types"]
    assert summary["analysis_version"] == "openproctor-2.0" and summary["score_percent"] == 50 and summary["pass_mark"] == 70.0


def test_multiple_violations_aggregated():
    res = verdict_for(_violations(3, "TAB_HIDDEN", 1) + _violations(2, "GAZE_AWAY", 1), score=10, max_score=10)
    assert res.type_counts["TAB_HIDDEN"] == 3 and res.type_counts["GAZE_AWAY"] == 2 and res.total_violations == 5
    assert res.violation_types == ["GAZE_AWAY", "TAB_HIDDEN"]  # отсортированные уникальные типы


def test_pass_mark_from_exam_and_default():
    assert verdict_for([], score=65, max_score=100, pass_mark=60).verdict == "passed"
    assert verdict_for([], score=65, max_score=100).verdict == "failed"  # OpenProctorAI: жёстко 70
    res = verdict_for([], score=69.9, max_score=100)
    assert res.verdict == "failed" and res.score_percent == 69  # int(), как в ExamAnalyzer


# ----------------------------------------------------------------------------- API
async def _answer_correct(client, headers, started: dict) -> None:
    q = started["session"]["questions"][0]
    option = next(o for o in q["options"] if o["text"] == "Верно")
    r = await client.patch(f"/api/v1/sessions/{started['session_id']}/answers", json={"answers": [{"question_id": q["question_id"], "answer": {"option_id": option["id"]}, "idempotency_key": f"k-{started['session_id']}"}]}, headers=headers)
    assert r.status_code == 200, r.text


@pytest.mark.asyncio
async def test_verdict_recompute_and_override(client, monkeypatch, start_exam_session, make_event, student_headers, teacher_headers, proctor_headers, committee_headers):
    published: list[tuple[str, dict, dict]] = []

    async def _capture(event_type, data, **kw):  # noqa: ANN001, ANN003, ANN202
        published.append((event_type, data, kw))

    monkeypatch.setattr(verdict_module, "publish_event", _capture)
    started = await start_exam_session(client, student_headers, teacher_headers, student_email="student@example.edu", title="Verdict exam", pass_score_percent=60, results_visibility="immediately")
    sid, exam_id = started["session_id"], started["exam_id"]
    await _answer_correct(client, student_headers, started)
    r = await client.post(f"/api/v1/sessions/{sid}/events", json={"events": [make_event("PHONE_DETECTED", -5, -5, seq=1)]}, headers=student_headers)
    assert r.json()["incidents_created"] == 1
    # override до завершения невозможен
    assert (await client.patch(f"/api/v1/sessions/{sid}/verdict-override", json={"action": "annulled", "reason": "рано"}, headers=teacher_headers)).status_code == 409
    r = await client.post(f"/api/v1/sessions/{sid}/submit", json={"confirm": True}, headers=student_headers)
    assert r.status_code == 200 and r.json()["status"] == "COMPLETED"
    assert "verdict" not in r.json() or r.json()["verdict"] is None  # студенту вердикт не отдаётся

    # вердикт виден сотрудникам: результаты, список сессий, карточка сессии, объяснение риска, карточка проктора
    rows = (await client.get(f"/api/v1/exams/{exam_id}/results", headers=teacher_headers)).json()
    row = next(x for x in rows if x["session_id"] == sid)
    assert row["verdict"] == "suspicious" and row["ai_summary"]["total_severity"] == 4 and row["verdict_override"] is None and row["passed"] is True  # Σ=4 ≤ 5
    brief = next(x for x in (await client.get(f"/api/v1/exams/{exam_id}/sessions", headers=teacher_headers)).json() if x["id"] == sid)
    assert brief["verdict"] == "suspicious" and brief["ai_summary"]["type_counts"] == {"PHONE_DETECTED": 1}
    assert (await client.get(f"/api/v1/sessions/{sid}", headers=teacher_headers)).json()["verdict"] == "suspicious"
    assert (await client.get(f"/api/v1/proctor/sessions/{sid}", headers=proctor_headers)).json()["verdict"] == "suspicious"
    assert any(e == "session.verdict" and d["verdict"] == "suspicious" and kw.get("to_session") is False for e, d, kw in published)

    # студент: без вердикта и сводки, только annulled
    mine = next(x for x in (await client.get("/api/v1/sessions/mine", headers=student_headers)).json() if x["id"] == sid)
    assert mine["verdict"] is None and mine["ai_summary"] is None and mine["annulled"] is False
    own = (await client.get(f"/api/v1/sessions/{sid}", headers=student_headers)).json()
    assert own["verdict"] is None and own["ai_summary"] is None and own["annulled"] is False
    res = (await client.get(f"/api/v1/sessions/{sid}/results", headers=student_headers)).json()
    assert res["passed"] is True and res["annulled"] is False and "verdict" not in res and "ai_summary" not in res

    # права: студент и проктор — 403; невалидные action/reason — 422
    body = {"action": "annulled", "reason": "Телефон подтверждён по evidence"}
    assert (await client.patch(f"/api/v1/sessions/{sid}/verdict-override", json=body, headers=student_headers)).status_code == 403
    assert (await client.patch(f"/api/v1/sessions/{sid}/verdict-override", json=body, headers=proctor_headers)).status_code == 403
    assert (await client.patch(f"/api/v1/sessions/{sid}/verdict-override", json={"action": "flagged", "reason": "xxx"}, headers=teacher_headers)).status_code == 422
    assert (await client.patch(f"/api/v1/sessions/{sid}/verdict-override", json={"action": "passed", "reason": "ok"}, headers=teacher_headers)).status_code == 422
    assert (await client.patch(f"/api/v1/sessions/{sid}/verdict-override", json={"action": "passed", "reason": "   "}, headers=teacher_headers)).status_code == 422

    # преподаватель — не владелец экзамена и курса → 403
    async with get_session_factory()() as db:
        exam = (await db.execute(select(Exam).where(Exam.id == exam_id))).scalar_one()
        owner, course = exam.owner_id, exam.course_id
        exam.owner_id, exam.course_id = started["student_id"], None
        db.add(exam)
        await db.commit()
    assert (await client.patch(f"/api/v1/sessions/{sid}/verdict-override", json=body, headers=teacher_headers)).status_code == 403
    async with get_session_factory()() as db:
        exam = (await db.execute(select(Exam).where(Exam.id == exam_id))).scalar_one()
        exam.owner_id, exam.course_id = owner, course
        db.add(exam)
        await db.commit()

    # преподаватель-владелец аннулирует: аудит, WS, студент видит «аннулирован» и passed=false
    r = await client.patch(f"/api/v1/sessions/{sid}/verdict-override", json=body, headers=teacher_headers)
    assert r.status_code == 200, r.text
    out = r.json()
    assert out["verdict_override"] == "annulled" and out["verdict"] == "suspicious" and out["override_reason"] == body["reason"] and out["override_by"] and out["override_at"] and out["annulled"] is True
    async with get_session_factory()() as db:
        audit = (await db.execute(select(AuditLog).where(AuditLog.object_id == sid, AuditLog.action == "session.verdict_override"))).scalars().all()
        assert len(audit) == 1 and audit[0].new_values["verdict_override"] == "annulled" and audit[0].actor_role == "teacher"
    assert any(e == "session.verdict" and d["verdict_override"] == "annulled" and kw.get("to_session") is False for e, d, kw in published)
    res = (await client.get(f"/api/v1/sessions/{sid}/results", headers=student_headers)).json()
    assert res["annulled"] is True and res["passed"] is False and "verdict" not in res
    mine = next(x for x in (await client.get("/api/v1/sessions/mine", headers=student_headers)).json() if x["id"] == sid)
    assert mine["annulled"] is True and mine["verdict_override"] is None and mine["override_reason"] is None

    # review отклоняет телефон → вердикт пересчитан (passed), решение человека не перезаписано
    inc = next(i for i in (await client.get(f"/api/v1/sessions/{sid}/incidents", headers=proctor_headers)).json() if i["incident_type"] == "PHONE_DETECTED")
    r = await client.patch(f"/api/v1/incidents/{inc['id']}/review", json={"decision": "REJECTED", "comment": "Калькулятор"}, headers=proctor_headers)
    assert r.status_code == 200
    row = next(x for x in (await client.get(f"/api/v1/exams/{exam_id}/results", headers=teacher_headers)).json() if x["session_id"] == sid)
    assert row["verdict"] == "passed" and row["verdict_override"] == "annulled" and row["passed"] is False and row["annulled"] is True
    r = await client.get(f"/api/v1/sessions/{sid}/risk", headers=teacher_headers)
    assert r.json()["score"] == 0.0 and r.json()["verdict"] == "passed" and r.json()["verdict_override"] == "annulled"

    # комиссия может изменить решение («Засчитать»)
    r = await client.patch(f"/api/v1/sessions/{sid}/verdict-override", json={"action": "passed", "reason": "Решение комиссии по апелляции"}, headers=committee_headers)
    assert r.status_code == 200 and r.json()["verdict_override"] == "passed" and r.json()["annulled"] is False
    res = (await client.get(f"/api/v1/sessions/{sid}/results", headers=student_headers)).json()
    assert res["annulled"] is False and res["passed"] is True


@pytest.mark.asyncio
async def test_terminated_session_gets_verdict_and_manual_grading_recomputes(client, start_exam_session, make_event, student2_headers, teacher_headers, proctor_headers):
    started = await start_exam_session(client, student2_headers, teacher_headers, student_email="student2@example.edu", title="Terminated verdict exam")
    sid = started["session_id"]
    batch = [make_event("MULTIPLE_FACES", -9, -9, seq=1), make_event("FACE_MISSING", -6, -6, seq=2), make_event("VOICE_ACTIVITY", -3, -3, seq=3)]
    assert (await client.post(f"/api/v1/sessions/{sid}/events", json={"events": batch}, headers=student2_headers)).json()["accepted"] == 3
    r = await client.post(f"/api/v1/sessions/{sid}/terminate", params={"reason": "второй человек в кадре"}, headers=proctor_headers)
    assert r.status_code == 200, r.text
    r = await client.get(f"/api/v1/sessions/{sid}/risk", headers=teacher_headers)
    # Σ = 5+4+3 = 12 > 10 → violation; риск финализирован и при terminate: n=3 → 60, Σ·5 = 60 → 0.6
    assert r.json()["verdict"] == "violation" and r.json()["score"] == 0.6 and r.json()["reference"] == "peak"
    tl = (await client.get(f"/api/v1/sessions/{sid}/risk/timeline", headers=teacher_headers)).json()["points"]
    scores = [p["score"] for p in tl]
    assert scores == sorted(scores) and scores[-1] == 0.6 and scores[0] == 0.0  # накопительная формула в моменты событий
    # ручная оценка пересчитывает вердикт (процент влияет только при отсутствии нарушений, но ai_summary обновляется)
    async with get_session_factory()() as db:
        before = (await db.execute(select(ExamSession).where(ExamSession.id == sid))).scalar_one().ai_summary["computed_at"]
    r = await client.post(f"/api/v1/sessions/{sid}/answers/{started['question_id']}/grade", json={"score": 1, "comment": "ok"}, headers=teacher_headers)
    assert r.status_code == 200, r.text
    async with get_session_factory()() as db:
        s = (await db.execute(select(ExamSession).where(ExamSession.id == sid))).scalar_one()
        assert s.verdict == "violation" and s.ai_summary["score_percent"] == 100 and s.ai_summary["computed_at"] >= before

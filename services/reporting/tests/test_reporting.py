"""Тесты пакета proctoring_reporting (ТЗ §8, §37)."""

from __future__ import annotations

import io

from openpyxl import load_workbook

from proctoring_reporting import cohen_kappa, exam_report, research_metrics, session_report, to_csv, to_html, to_json, to_xlsx


def _session_data() -> dict:
    return {
        "generated_at": "2026-09-09T12:00:00Z",
        "session": {"id": "s1", "attempt_no": 1, "status": "COMPLETED", "score": 8.0, "max_score": 10.0, "risk_score": 0.42, "risk_level": "medium", "technical_score": 0.1, "policy_version": "policy-1.0.0", "ai_profile_version": "balanced-1.0.0", "model_versions": {"face_landmarker": "1.0"}},
        "student": {"id": "u1", "full_name": "Студент", "email": "s@example.edu", "student_id": "S1", "group": "IS-21"},
        "exam": {"id": "e1", "title": "Экзамен", "proctoring_mode": "HYBRID", "pass_score_percent": 60},
        "answers": [{"question_id": "q1", "text": "Q1", "question_type": "single_choice", "max_points": 5, "auto_score": 5, "answer": {"option_id": "x"}, "order": 0}, {"question_id": "q2", "text": "Q2", "question_type": "essay", "max_points": 5, "auto_score": None, "manual_score": 3, "answer": {"text": "..."}, "order": 1}],
        "identity_checks": [{"check_type": "face_verify", "result": "passed", "confidence": 0.9, "quality_score": 0.8}],
        "incidents": [
            {"id": "i1", "incident_type": "PHONE_DETECTED", "family": "object", "severity": "high", "status": "CONFIRMED", "is_technical": False, "factors": {"co_occurring_families": ["object", "head"]}, "reviews": [{"reviewer_id": "p1", "reviewer_role": "proctor", "decision": "CONFIRMED"}], "risk_contribution": 0.5},
            {"id": "i2", "incident_type": "CAMERA_LOST", "family": "technical", "severity": "low", "status": "NEW", "is_technical": True},
        ],
        "events": [{"id": "ev1", "event_type": "NETWORK_LOST", "is_technical": True, "severity": "low"}],
        "risk_timeline": [{"at": "2026-09-09T10:00:00Z", "score": 0.2, "raw_score": 0.3, "level": "low"}],
        "evidence": [{"id": "m1", "media_kind": "video_clip", "sha256": "abc", "duration_ms": 16000, "status": "VERIFIED", "incident_id": "i1"}],
    }


def test_session_report_structure():
    r = session_report(_session_data())
    assert r["score"]["percent"] == 80.0 and r["score"]["passed"] is True
    assert [q["score"] for q in r["questions"]] == [5.0, 3.0]
    assert len(r["incidents"]) == 1 and r["incidents"][0]["factors"]["co_occurring_families"] == ["object", "head"]
    assert r["technical"]["count"] == 2 and r["incident_summary"]["confirmed"] == 1
    assert r["evidence"][0]["sha256"] == "abc" and r["versions"]["policy_version"] == "policy-1.0.0"


def test_session_report_student_view_hides_evidence_and_factors():
    d = _session_data()
    d["options"] = {"include_evidence": False, "include_factors": False}
    r = session_report(d)
    assert "evidence" not in r and "factors" not in r["incidents"][0] and r["risk"]["top_factors"] is None


def test_exam_report():
    r = exam_report({
        "exam": {"id": "e1", "title": "Экзамен", "pass_score_percent": 50, "max_score": 10},
        "assigned_count": 5,
        "sessions": [
            {"id": "s1", "user_id": "u1", "status": "COMPLETED", "score": 9, "max_score": 10, "risk_level": "low"},
            {"id": "s2", "user_id": "u2", "status": "COMPLETED", "score": 4, "max_score": 10, "risk_level": "high"},
            {"id": "s3", "user_id": "u3", "status": "TERMINATED", "risk_level": "medium"},
        ],
        "incidents": [{"incident_type": "PHONE_DETECTED", "status": "CONFIRMED", "session_id": "s2"}, {"incident_type": "PHONE_DETECTED", "status": "REJECTED", "session_id": "s1"}, {"incident_type": "CAMERA_LOST", "status": "NEW", "session_id": "s1", "is_technical": True}],
        "questions": [{"question_id": "q1", "text": "Q", "attempts": 2, "mean_ratio": 0.95}],
    })
    assert r["participants"]["assigned"] == 5 and r["participants"]["completed"] == 2 and r["participants"]["terminated"] == 1
    assert r["scores"]["mean"] == 65.0 and r["scores"]["median"] == 65.0 and r["scores"]["pass_rate"] == 0.5
    assert r["scores"]["distribution"][9]["count"] == 1 and r["scores"]["distribution"][4]["count"] == 1
    assert r["incidents"]["by_type"]["PHONE_DETECTED"] == {"CONFIRMED": 1, "REJECTED": 1} and r["incidents"]["total"] == 2
    assert r["risk_distribution"] == {"low": 1, "medium": 1, "high": 1}
    assert r["questions"][0]["flag"] == "too_easy"


def test_research_metrics_and_kappa():
    incidents = [
        {"session_id": "s1", "incident_type": "PHONE_DETECTED", "status": "CONFIRMED", "reviews": [{"reviewer_id": "a", "decision": "CONFIRMED"}, {"reviewer_id": "b", "decision": "CONFIRMED"}], "factors": {"co_occurring_families": ["object", "head"]}},
        {"session_id": "s2", "incident_type": "PHONE_DETECTED", "status": "REJECTED", "reviews": [{"reviewer_id": "a", "decision": "REJECTED"}, {"reviewer_id": "b", "decision": "CONFIRMED"}], "factors": {"co_occurring_families": ["object"]}},
        {"session_id": "s3", "incident_type": "PHONE_DETECTED", "status": "CONFIRMED", "source": "manual", "reviews": []},
        {"session_id": "s4", "incident_type": "FACE_MISSING", "status": "NEEDS_REVIEW", "reviews": []},
    ]
    m = research_metrics({"incidents": incidents, "snapshots": [{"score": 0.3, "raw_score": 0.5}, {"score": 0.4, "raw_score": 0.4}], "sessions_total": 10})
    pd = m["per_detector"]["PHONE_DETECTED"]
    assert pd["tp"] == 1 and pd["fp"] == 1 and pd["fn"] == 1
    assert pd["precision"] == 0.5 and pd["recall"] == 0.5 and pd["f1"] == 0.5
    assert pd["fpr"] == round(1 / (1 + 7), 4) and pd["fnr"] == 0.5
    assert m["per_detector"]["FACE_MISSING"]["pending"] == 1
    assert m["agreement_ai_human"]["rate"] == 0.5 and m["inter_rater"]["pairs"] == 2
    assert m["fusion"]["multimodal"]["count"] == 1 and m["fusion"]["single_signal"]["count"] == 3
    assert m["temporal_smoothing"]["mean_abs_diff"] == 0.1
    assert cohen_kappa([("A", "A"), ("B", "B"), ("A", "B"), ("B", "A")]) == 0.0
    assert cohen_kappa([("A", "A"), ("B", "B")]) == 1.0


def test_exporters():
    rows = [{"a": 1, "b": "x"}, {"a": 2, "c": {"k": "v"}}]
    csv_text = to_csv(rows)
    assert csv_text.splitlines()[0] == "a,b,c" and '"{""k"": ""v""}"' in csv_text
    xlsx = to_xlsx({"Sessions": rows, "Empty": []})
    wb = load_workbook(io.BytesIO(xlsx))
    assert wb.sheetnames == ["Sessions", "Empty"] and wb["Sessions"]["A1"].value == "a" and wb["Sessions"]["A3"].value == 2
    assert '"a": 1' in to_json(rows)
    html = to_html(session_report(_session_data()))
    assert "<html" in html and "Отчёт по экзаменационной сессии" in html and "PHONE_DETECTED" in html and "<script" not in html
    html2 = to_html({"report_type": "exam", "participants": {"x": "<b>"}})
    assert "&lt;b&gt;" in html2


def test_session_report_verdict_staff_and_student_views():
    """Авто-вердикт OpenProctorAI и решение человека (ADR-022): сотрудник видит всё, студент — только annulled."""
    d = _session_data()
    d["session"].update({"verdict": "violation", "verdict_override": "annulled", "override_reason": "Телефон подтверждён", "override_at": "2026-09-09T13:00:00Z", "ai_summary": {"total_violations": 3, "total_severity": 12, "type_counts": {"PHONE_DETECTED": 2, "VOICE_ACTIVITY": 1}, "analysis_version": "openproctor-2.0"}})
    r = session_report(d)
    assert r["verdict"]["verdict"] == "violation" and r["verdict"]["final"] == "annulled" and r["verdict"]["annulled"] is True and r["verdict"]["total_severity"] == 12
    assert r["score"]["passed"] is False  # аннулированный результат не считается сданным
    html = to_html(r)
    assert "AI-вердикт (OpenProctorAI) и решение человека" in html and "PHONE_DETECTED: 2" in html
    d["options"] = {"include_evidence": False, "include_factors": False}
    r = session_report(d)
    assert r["verdict"] == {"annulled": True}


def test_exam_report_verdict_distribution():
    r = exam_report({
        "exam": {"id": "e1", "title": "Экзамен"},
        "sessions": [
            {"id": "s1", "user_id": "u1", "status": "COMPLETED", "verdict": "passed"},
            {"id": "s2", "user_id": "u2", "status": "COMPLETED", "verdict": "violation", "verdict_override": "annulled", "total_severity": 14},
            {"id": "s3", "user_id": "u3", "status": "COMPLETED", "verdict": "suspicious"},
            {"id": "s4", "user_id": "u4", "status": "IN_PROGRESS"},
        ],
    })
    assert r["verdict_distribution"] == {"passed": 1, "failed": 0, "suspicious": 1, "warning": 0, "violation": 0, "annulled": 1}
    s2 = next(s for s in r["sessions"] if s["session_id"] == "s2")
    assert s2["verdict"] == "violation" and s2["verdict_override"] == "annulled" and s2["total_severity"] == 14.0

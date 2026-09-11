"""Формула риска и severity OpenProctorAI (ADR-022): чистые функции, severity на ingest, мгновенные инциденты."""

from __future__ import annotations

import pytest

from app.services.openproctor import ScoredEvent, cumulative_timeline, evaluate, risk_level, risk_score_100, severity_for


def test_risk_score_formula():
    assert risk_score_100(0, 0) == 0
    assert risk_score_100(1, 4) == 20  # max(20, 20)
    assert risk_score_100(1, 5) == 25  # severity-член больше count-члена
    assert risk_score_100(3, 11) == 60  # max(60, 55)
    assert risk_score_100(6, 0) == 100 and risk_score_100(2, 30) == 100  # min(100, …)
    assert risk_score_100(1, 2.5) == 20 and risk_score_100(0, 3.9) == 19  # int(Σ·5), как в дашборде OpenProctorAI


def test_risk_levels():
    assert [risk_level(x) for x in (0.0, 0.29, 0.3, 0.59, 0.6, 1.0)] == ["low", "low", "medium", "medium", "high", "high"]


def test_evaluate_factors_and_contributions():
    evs = [ScoredEvent("PHONE_DETECTED", 4, "phone", "e1"), ScoredEvent("PHONE_DETECTED", 4, "phone", "e2"), ScoredEvent("GAZE_AWAY", 1, "gaze_away", "e3"), ScoredEvent("VOICE_ACTIVITY", 3, "voice_activity", "e4")]
    b = evaluate(evs)
    assert b.n == 4 and b.total_severity == 12 and b.score == 0.8 and b.level == "high"  # max(80, 60)
    assert [f["event_type"] for f in b.factors] == ["PHONE_DETECTED", "VOICE_ACTIVITY", "GAZE_AWAY"]  # по severity_sum
    assert b.factors[0]["count"] == 2 and b.factors[0]["severity_sum"] == 8 and b.factors[0]["event_ids"] == ["e1", "e2"]
    assert abs(sum(f["contribution"] for f in b.factors) - b.score) < 1e-6


def test_cumulative_timeline_is_monotonic():
    tl = cumulative_timeline([(3.0, ScoredEvent("TAB_HIDDEN", 2)), (1.0, ScoredEvent("PHONE_DETECTED", 4)), (2.0, ScoredEvent("MULTIPLE_FACES", 5))])
    assert [t for t, _ in tl] == [1.0, 2.0, 3.0]
    assert [b.score for _, b in tl] == [0.2, 0.45, 0.6]  # max(20,20); max(40,45); max(60,55)


def test_severity_mapping():
    assert severity_for("PHONE_DETECTED") == 4 and severity_for("MULTIPLE_FACES") == 5 and severity_for("IDENTITY_MISMATCH") == 5 and severity_for("FACE_MISSING") == 4
    assert severity_for("BOOK_PAPER_DETECTED") == 3 and severity_for("BOOK_PAPER_DETECTED", {"op_type": "object_detected"}) == 1
    assert severity_for("SECOND_DEVICE_DETECTED") == 3 and severity_for("VOICE_ACTIVITY") == 3 and severity_for("TAB_HIDDEN") == 2 and severity_for("WINDOW_BLUR") == 2
    assert severity_for("GAZE_AWAY") == 1 and severity_for("HEAD_AWAY") == 1 and severity_for("COPY_PASTE") == 1 and severity_for("PROCTOR_MANUAL") == 1
    assert severity_for("CAMERA_LOST", is_technical=True) == 0 and severity_for("NETWORK_LOST", is_technical=True) == 0


@pytest.mark.asyncio
async def test_severity_computed_on_ingest_and_instant_incidents(client, start_exam_session, make_event, student_headers, teacher_headers, proctor_headers):
    started = await start_exam_session(client, student_headers, teacher_headers, student_email="student@example.edu", title="Severity ingest exam")
    sid = started["session_id"]
    expected = {
        "PHONE_DETECTED": 4, "SECOND_DEVICE_DETECTED": 3, "MULTIPLE_FACES": 5, "IDENTITY_MISMATCH": 5, "FACE_MISSING": 4, "GAZE_AWAY": 1, "HEAD_AWAY": 1,
        "VOICE_ACTIVITY": 3, "TAB_HIDDEN": 2, "WINDOW_BLUR": 2, "COPY_PASTE": 1, "CAMERA_LOST": 0,
    }
    # мгновенные события (started_at = ended_at), клиентские severity_score/op_severity игнорируются
    batch = [make_event(t, -30 + i, -30 + i, seq=i + 1, payload={"op_severity": 99, "severity_score": 99}, severity_score=99) for i, t in enumerate(expected)]
    book = make_event("BOOK_PAPER_DETECTED", -2, -2, seq=50, payload={"op_type": "object_detected", "details": "book"})
    book_plain = make_event("BOOK_PAPER_DETECTED", -1, -1, seq=51)
    r = await client.post(f"/api/v1/sessions/{sid}/events", json={"events": [*batch, book, book_plain]}, headers=student_headers)
    assert r.status_code == 200 and r.json()["accepted"] == len(batch) + 2, r.text
    events = {e["client_event_id"]: e for e in (await client.get(f"/api/v1/sessions/{sid}/events", headers=proctor_headers)).json()}
    for ev in batch:
        assert events[ev["client_event_id"]]["severity_score"] == expected[ev["event_type"]], ev["event_type"]
    assert events[book["client_event_id"]]["severity_score"] == 1 and events[book_plain["client_event_id"]]["severity_score"] == 3
    # каждое событие сразу в инциденте; academic-инциденты — в очереди NEEDS_REVIEW
    assert all(e["incident_id"] for e in events.values())
    incs = (await client.get(f"/api/v1/sessions/{sid}/incidents", headers=proctor_headers)).json()
    assert all(i["status"] == "NEEDS_REVIEW" for i in incs if not i["is_technical"]) and any(i["is_technical"] for i in incs)
    # 13 academic, Σ = 31+1+3 = 35 → max(min(100, 260), min(100, 175)) → 1.0; технические отдельно
    r = (await client.get(f"/api/v1/sessions/{sid}/risk", headers=proctor_headers)).json()
    assert r["violations"] == 13 and r["total_severity"] == 35 and r["score"] == 1.0 and r["level"] == "high" and r["technical_score"] == 0.2


@pytest.mark.asyncio
async def test_single_instant_event_and_cumulative_live_risk(client, start_exam_session, make_event, student2_headers, teacher_headers, proctor_headers):
    started = await start_exam_session(client, student2_headers, teacher_headers, student_email="student2@example.edu", title="Instant incident exam")
    sid = started["session_id"]
    r = await client.post(f"/api/v1/sessions/{sid}/events", json={"events": [make_event("GAZE_AWAY", -1, -1, seq=1)]}, headers=student2_headers)
    body = r.json()
    assert body["incidents_created"] == 1 and body["risk"]["score"] == 0.2 and body["risk"]["level"] == "low"
    inc = (await client.get(f"/api/v1/sessions/{sid}/incidents", headers=proctor_headers)).json()
    assert len(inc) == 1 and inc[0]["status"] == "NEEDS_REVIEW" and inc[0]["incident_type"] == "GAZE_AWAY" and inc[0]["risk_contribution"] == 0.2
    # позднее событие из офлайн-очереди (старше окна merge) всё равно попадает в инцидент и в накопительный риск
    r = await client.post(f"/api/v1/sessions/{sid}/events", json={"events": [make_event("TAB_HIDDEN", -900, -899, seq=2, source="client_browser")]}, headers=student2_headers)
    assert r.json()["incidents_created"] == 1 and r.json()["risk"]["score"] == 0.4  # n=2 → 40, Σ=3 → 15
    live = (await client.get(f"/api/v1/proctor/live?exam_id={started['exam_id']}", headers=proctor_headers)).json()["participants"][0]
    assert live["risk"]["score"] == 0.4 and live["risk"]["level"] == "medium" and {f["event_type"] for f in live["risk"]["top_factors"]} == {"GAZE_AWAY", "TAB_HIDDEN"}

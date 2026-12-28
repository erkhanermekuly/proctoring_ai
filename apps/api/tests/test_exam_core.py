import asyncio
import hashlib
from datetime import timedelta

from fastapi.testclient import TestClient
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.models import (
    AnswerRevision,
    IncidentReview,
    ProctoringEvent,
    ProctoringIncident,
    StudentAnswer,
)
from app.risk_engine import RULE_VERSION
from app.timeutils import utc_now
from tests.conftest import FakeStorage, bearer
from tests.helpers import assign, create_published_exam, event, iso, start_session


def test_exam_core_autosave_and_final_lock(
    client: TestClient,
    admin_tokens: dict[str, str],
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
    storage: FakeStorage,
) -> None:
    # «После проверки»: до ручной проверки эссе балл студенту не показывается.
    exam = create_published_exam(client, teacher_tokens, results_visibility="AFTER_GRADING")
    exam_id, question_id, essay_id = exam["exam_id"], exam["question_id"], exam["essay_id"]
    correct_option, wrong_option = exam["correct_option_id"], exam["wrong_option_id"]
    exam_view = client.get(f"/api/v1/exams/{exam_id}", headers=bearer(teacher_tokens))
    assert exam_view.status_code == 200
    assert "correct_answer_json" not in exam_view.text
    assert exam_view.json()["starts_at"].endswith("Z")

    assignment_id = assign(client, teacher_tokens, exam_id, "student-a")
    assignments = client.get("/api/v1/me/assignments", headers=bearer(student_tokens))
    assert assignments.status_code == 200
    assert assignments.json()[0]["id"] == assignment_id
    assert assignments.json()[0]["can_start"] is True
    assert "questions" not in assignments.json()[0]["exam"]

    started = start_session(client, student_tokens, assignment_id)
    session_id = started["session_id"]
    assert started["status"] == "IN_PROGRESS"
    assert started["server_deadline"].endswith("Z")

    heartbeat = client.post(
        f"/api/v1/sessions/{session_id}/heartbeat", headers=bearer(student_tokens)
    )
    assert heartbeat.status_code == 200
    assert heartbeat.json()["server_deadline"].endswith("Z")
    assert heartbeat.json()["server_deadline"] == started["server_deadline"]

    detail = client.get(f"/api/v1/sessions/{session_id}", headers=bearer(student_tokens))
    assert detail.status_code == 200
    assert {q["id"] for q in detail.json()["exam"]["questions"]} == {question_id, essay_id}
    assert detail.json()["server_time"].endswith("Z")

    event_batch = {"events": [event(1, severity="medium")]}
    ingested = client.post(
        f"/api/v1/sessions/{session_id}/events", headers=bearer(student_tokens), json=event_batch
    )
    assert ingested.status_code == 200, ingested.text
    assert ingested.json()["accepted"] == 1
    assert ingested.json()["last_confirmed_sequence"] == 1
    assert set(ingested.json()["event_ids"]) == {"1"}
    replayed = client.post(
        f"/api/v1/sessions/{session_id}/events", headers=bearer(student_tokens), json=event_batch
    )
    assert replayed.status_code == 200
    assert replayed.json()["accepted"] == 0
    assert replayed.json()["event_ids"] == ingested.json()["event_ids"]
    sync_state = client.get(
        f"/api/v1/sessions/{session_id}/sync-state", headers=bearer(student_tokens)
    )
    assert sync_state.status_code == 200
    assert sync_state.json()["last_confirmed_event_sequence"] == 1
    assert sync_state.json()["server_deadline"].endswith("Z")

    risk = client.get(f"/api/v1/sessions/{session_id}/risk", headers=bearer(teacher_tokens))
    assert risk.status_code == 200
    assert risk.json()["rule_version"] == RULE_VERSION
    assert risk.json()["factors"][0]["event_type"] == "TAB_HIDDEN"
    incidents = client.get(
        f"/api/v1/sessions/{session_id}/incidents", headers=bearer(teacher_tokens)
    )
    assert incidents.status_code == 200
    assert len(incidents.json()) == 1
    incident_id = incidents.json()[0]["id"]
    assert incidents.json()[0]["status"] == "NEEDS_REVIEW"
    assert incidents.json()[0]["events"][0]["event_type"] == "TAB_HIDDEN"
    queue = client.get("/api/v1/incidents?status=NEEDS_REVIEW", headers=bearer(teacher_tokens))
    assert queue.status_code == 200
    assert [item["id"] for item in queue.json()] == [incident_id]

    review_payload = {
        "decision": "INCONCLUSIVE",
        "rationale": "Недостаточно контекста для подтверждения нарушения.",
        "idempotency_key": "incident-review-0001",
    }
    reviewed = client.post(
        f"/api/v1/incidents/{incident_id}/review",
        headers=bearer(teacher_tokens),
        json=review_payload,
    )
    assert reviewed.status_code == 200
    assert reviewed.json()["status"] == "INCONCLUSIVE"
    review_replay = client.post(
        f"/api/v1/incidents/{incident_id}/review",
        headers=bearer(teacher_tokens),
        json=review_payload,
    )
    assert review_replay.status_code == 200

    async def event_id() -> str:
        async with session_factory() as db:
            value = await db.scalar(
                select(ProctoringEvent.id).where(ProctoringEvent.session_id == session_id)
            )
            assert value is not None
            return value

    evidence_bytes = b"\x1a\x45\xdf\xa3evidence-bytes"  # сигнатура EBML (WebM)
    now = utc_now()
    evidence = client.post(
        f"/api/v1/sessions/{session_id}/evidence",
        headers=bearer(student_tokens),
        json={
            "idempotency_key": "evidence-upload-0001",
            "media_type": "video/webm",
            "codec": "VP9",
            "sha256": hashlib.sha256(evidence_bytes).hexdigest(),
            "size_bytes": len(evidence_bytes),
            "duration_ms": 14_000,
            "started_at": iso(now - timedelta(seconds=7)),
            "ended_at": iso(now + timedelta(seconds=7)),
            "trigger_event_ids": [asyncio.run(event_id())],
        },
    )
    assert evidence.status_code == 201, evidence.text
    evidence_id = evidence.json()["id"]
    upload = client.put(
        f"/api/v1/sessions/{session_id}/evidence/{evidence_id}/content",
        headers={**bearer(student_tokens), "Content-Type": "video/webm"},
        content=evidence_bytes,
    )
    assert upload.status_code == 204
    stored_keys = [key for key in storage.objects if evidence_id in key]
    assert len(stored_keys) == 1
    # Ключ объекта по ТЗ §21: tenant/{org}/exam/{exam}/session/{session}/...
    assert stored_keys[0].startswith(f"tenant/org-a/exam/{exam_id}/session/{session_id}/")
    assert storage.objects[stored_keys[0]] == evidence_bytes
    listed = client.get(f"/api/v1/sessions/{session_id}/evidence", headers=bearer(teacher_tokens))
    assert listed.status_code == 200
    assert listed.json()[0]["sha256"] == hashlib.sha256(evidence_bytes).hexdigest()
    download = client.post(
        f"/api/v1/sessions/{session_id}/evidence/{evidence_id}/download-url",
        headers=bearer(teacher_tokens),
    )
    assert download.status_code == 200
    media_url = download.json()["url"]
    assert media_url.startswith("/api/v1/media/")
    played = client.get(media_url)
    assert played.status_code == 200
    assert played.content == evidence_bytes
    assert played.headers["content-type"] == "video/webm"
    partial = client.get(media_url, headers={"Range": "bytes=2-5"})
    assert partial.status_code == 206
    assert partial.content == evidence_bytes[2:6]
    assert partial.headers["content-range"] == f"bytes 2-5/{len(evidence_bytes)}"
    assert client.get(media_url.replace("/media/", "/media/x")).status_code == 404

    first_payload = {
        "question_id": question_id,
        "value": correct_option,
        "expected_version": 0,
        "idempotency_key": "answer-save-0001",
        "client_timestamp": iso(now),
    }
    first = client.patch(
        f"/api/v1/sessions/{session_id}/answers", headers=bearer(student_tokens), json=first_payload
    )
    assert first.status_code == 200
    assert first.json()["version"] == 1
    assert first.json()["server_timestamp"].endswith("Z")

    replay = client.patch(
        f"/api/v1/sessions/{session_id}/answers", headers=bearer(student_tokens), json=first_payload
    )
    assert replay.status_code == 200
    assert replay.json()["version"] == 1

    stale = client.patch(
        f"/api/v1/sessions/{session_id}/answers",
        headers=bearer(student_tokens),
        json={**first_payload, "value": wrong_option, "idempotency_key": "answer-save-0002"},
    )
    assert stale.status_code == 409
    assert stale.json()["detail"]["code"] == "ANSWER_VERSION_CONFLICT"

    second = client.patch(
        f"/api/v1/sessions/{session_id}/answers",
        headers=bearer(student_tokens),
        json={
            **first_payload,
            "value": wrong_option,
            "expected_version": 1,
            "idempotency_key": "answer-save-0003",
        },
    )
    assert second.status_code == 200
    assert second.json()["version"] == 2

    essay_saved = client.patch(
        f"/api/v1/sessions/{session_id}/answers",
        headers=bearer(student_tokens),
        json={
            "question_id": essay_id,
            "value": "Detailed explanation",
            "expected_version": 0,
            "idempotency_key": "answer-save-essay-0001",
        },
    )
    assert essay_saved.status_code == 200

    monitor = client.get(f"/api/v1/exams/{exam_id}/sessions", headers=bearer(teacher_tokens))
    assert monitor.status_code == 200
    assert monitor.json()[0]["id"] == session_id
    assert monitor.json()[0]["open_incidents"] == 0
    assert monitor.json()[0]["student_name"] == "Student A"

    submitted = client.post(f"/api/v1/sessions/{session_id}/submit", headers=bearer(student_tokens))
    assert submitted.status_code == 200
    assert submitted.json()["status"] == "COMPLETED"
    assert submitted.json()["grading_status"] == "PENDING_MANUAL"
    # AFTER_GRADING (по умолчанию): пока есть непроверенные ответы, балл студенту скрыт.
    assert submitted.json()["score_earned"] is None
    assert submitted.json()["score_possible"] is None

    after_submit = client.get(f"/api/v1/sessions/{session_id}", headers=bearer(student_tokens))
    assert after_submit.json()["exam"]["questions"] == []

    graded = client.patch(
        f"/api/v1/sessions/{session_id}/answers/{essay_id}/grade",
        headers=bearer(teacher_tokens),
        json={"awarded_points": 1.5},
    )
    assert graded.status_code == 200
    assert graded.json()["awarded_points"] == 1.5
    assert graded.json()["grading_status"] == "GRADED"
    # Проверено: балл виден сразу, хотя эпизод попытки ещё ждёт решения проктора.
    shown = client.get(f"/api/v1/sessions/{session_id}", headers=bearer(student_tokens)).json()
    assert (shown["score_earned"], shown["score_possible"]) == (1.5, 3)
    assert shown["awaiting_proctor_review"] is True
    decided = client.post(
        f"/api/v1/incidents/{incident_id}/review",
        headers=bearer(teacher_tokens),
        json={
            "decision": "REJECTED",
            "rationale": "По записи видно, что нарушения не было.",
            "idempotency_key": "incident-review-0002",
        },
    )
    assert decided.status_code == 200, decided.text
    # Решение проктора балл не меняет: 0 за неверный выбор + 1.5 за эссе из 3.
    after_grading = client.get(f"/api/v1/sessions/{session_id}", headers=bearer(student_tokens))
    assert after_grading.json()["score_earned"] == 1.5
    assert after_grading.json()["score_possible"] == 3
    assert after_grading.json()["awaiting_proctor_review"] is False

    locked = client.patch(
        f"/api/v1/sessions/{session_id}/answers",
        headers=bearer(student_tokens),
        json={**first_payload, "expected_version": 2, "idempotency_key": "answer-save-0004"},
    )
    assert locked.status_code == 409

    async def revision_counts() -> tuple[int, int, int]:
        async with session_factory() as db:
            revisions = await db.scalar(
                select(func.count(AnswerRevision.id)).where(AnswerRevision.session_id == session_id)
            )
            answers = await db.scalar(
                select(func.count())
                .select_from(StudentAnswer)
                .where(StudentAnswer.session_id == session_id)
            )
            version = await db.scalar(
                select(func.max(StudentAnswer.version)).where(
                    StudentAnswer.session_id == session_id
                )
            )
            return int(revisions or 0), int(answers or 0), int(version or 0)

    assert asyncio.run(revision_counts()) == (3, 2, 2)

    async def incident_counts() -> tuple[int, int, str]:
        async with session_factory() as db:
            incident_count = await db.scalar(select(func.count(ProctoringIncident.id)))
            review_count = await db.scalar(select(func.count(IncidentReview.id)))
            original_event_type = await db.scalar(
                select(ProctoringEvent.event_type).where(ProctoringEvent.session_id == session_id)
            )
            return int(incident_count or 0), int(review_count or 0), str(original_event_type)

    assert asyncio.run(incident_counts()) == (1, 2, "TAB_HIDDEN")

    policy = client.post(
        "/api/v1/policies",
        headers=bearer(admin_tokens),
        json={
            "name": "Основная политика",
            "mode": "HYBRID",
            "risk_profile": "STRICT",
            "settings": {"retention_days": 30, "offline_action": "CONTINUE"},
        },
    )
    assert policy.status_code == 201
    assert policy.json()["version"] == 1
    second_version = client.post(
        "/api/v1/policies",
        headers=bearer(admin_tokens),
        json={"name": "Основная политика", "mode": "HYBRID", "risk_profile": "STRICT"},
    )
    assert second_version.json()["version"] == 2
    activated = client.post(
        f"/api/v1/policies/{policy.json()['id']}/activate", headers=bearer(admin_tokens)
    )
    assert activated.status_code == 200
    assert activated.json()["is_active"] is True

    # Активная политика фиксируется в снимке следующей сессии и меняет профиль риска.
    exam_two = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment_two = assign(client, teacher_tokens, exam_two["exam_id"], "student-a")
    started_two = start_session(client, student_tokens, assignment_two)
    client.post(
        f"/api/v1/sessions/{started_two['session_id']}/events",
        headers=bearer(student_tokens),
        json={"events": [event(1, "PHONE_DETECTED", source="client_ai", confidence=0.9)]},
    )
    strict_risk = client.get(
        f"/api/v1/sessions/{started_two['session_id']}/risk", headers=bearer(teacher_tokens)
    )
    assert strict_risk.json()["profile"] == "STRICT"

    report = client.get(f"/api/v1/reports/sessions/{session_id}", headers=bearer(teacher_tokens))
    assert report.status_code == 200
    assert report.json()["human_review_required"] is True
    assert report.json()["incident_counts"] == {"REJECTED": 1}
    assert report.json()["evidence_count"] == 1
    exported = client.get(
        f"/api/v1/reports/exams/{exam_id}/export.csv", headers=bearer(teacher_tokens)
    )
    assert exported.status_code == 200
    assert "session_id,student_id,status" in exported.text
    assert session_id in exported.text

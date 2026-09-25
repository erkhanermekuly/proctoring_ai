"""Evidence: связь клипа с инцидентом и окно записи из политики (ТЗ §16, ADR-025).

Клип снимается за pre секунд до нарушения и post после. На момент presign инцидента ещё нет —
события группируются в инцидент позже, поэтому связь устанавливается при завершении загрузки,
по client_event_ids. Проверяем это для запасного пути (backend streaming), где привязки не было.
"""

from __future__ import annotations

import uuid
from datetime import timedelta

from sqlalchemy import select

from app.core.db import get_session_factory
from app.core.time import utcnow
from app.models import User

CLIP = b"\x1aE\xdf\xa3fake-webm-evidence"


def _ev(event_type: str, start: float, end: float | None = None, *, seq: int = 0) -> dict:
    now = utcnow()
    return {
        "client_event_id": uuid.uuid4().hex, "seq": seq, "event_type": event_type, "source": "client_ai", "model_version": "test-1.0",
        "confidence": 0.9, "quality_score": 0.9, "started_at": (now + timedelta(seconds=start)).isoformat(),
        "ended_at": (now + timedelta(seconds=end)).isoformat() if end is not None else None, "payload": {},
    }


async def _start_session(client, teacher_headers, student_headers, student_email: str) -> str:
    title = f"Evidence {uuid.uuid4().hex[:6]}"
    r = await client.post("/api/v1/exams", json={"title": title, "duration_minutes": 30, "require_identity": False}, headers=teacher_headers)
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
    await client.post(f"/api/v1/sessions/{sid}/consent", json={"notice_version": "2026-09"}, headers=student_headers)
    r = await client.post(f"/api/v1/sessions/{sid}/start", headers=student_headers)
    assert r.json()["status"] == "IN_PROGRESS", r.text
    return sid


async def _presign(client, headers, sid: str) -> str:
    r = await client.post(
        "/api/v1/media/presign",
        json={"session_id": sid, "media_kind": "evidence_video", "content_type": "video/webm", "ext": "webm", "pre_seconds": 10, "post_seconds": 8, "trigger_at": utcnow().isoformat()},
        headers=headers,
    )
    assert r.status_code == 200, r.text
    return r.json()["media_id"]


async def test_stream_upload_links_clip_to_incident(client, teacher_headers, student_headers) -> None:
    """Запасной путь загрузки связывает клип с инцидентом по событиям, из-за которых он снят."""
    sid = await _start_session(client, teacher_headers, student_headers, "student@example.edu")
    ev = _ev("PHONE_DETECTED", -10, -9.8, seq=1)
    r = await client.post(f"/api/v1/sessions/{sid}/events", json={"events": [ev]}, headers=student_headers)
    assert r.status_code == 200, r.text
    assert r.json()["incidents_created"] == 1

    media_id = await _presign(client, student_headers, sid)
    r = await client.post(
        f"/api/v1/media/{media_id}/upload",
        files={"file": ("clip.webm", CLIP, "video/webm")},
        data={"client_event_ids": ev["client_event_id"]},
        headers=student_headers,
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["status"] == "VERIFIED" and body["sha256"]
    assert body["incident_id"], "клип должен попасть в карточку инцидента, иначе доказательство «ничьё»"
    assert body["pre_seconds"] == 10 and body["post_seconds"] == 8


async def test_stream_upload_without_event_ids_leaves_clip_unlinked(client, teacher_headers, student2_headers) -> None:
    """Контроль: без id событий связывать не с чем — клип загружается, но остаётся без инцидента."""
    sid = await _start_session(client, teacher_headers, student2_headers, "student2@example.edu")
    r = await client.post(f"/api/v1/sessions/{sid}/events", json={"events": [_ev("PHONE_DETECTED", -10, -9.8, seq=1)]}, headers=student2_headers)
    assert r.json()["incidents_created"] == 1

    media_id = await _presign(client, student2_headers, sid)
    r = await client.post(f"/api/v1/media/{media_id}/upload", files={"file": ("clip.webm", CLIP, "video/webm")}, headers=student2_headers)
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "VERIFIED"
    assert not r.json()["incident_id"]


async def test_session_snapshot_carries_evidence_window(client, teacher_headers, student_headers) -> None:
    """Окно записи из политики доезжает до браузера студента: движок берёт pre/post отсюда."""
    sid = await _start_session(client, teacher_headers, student_headers, "student@example.edu")
    r = await client.get(f"/api/v1/sessions/{sid}", headers=student_headers)
    assert r.status_code == 200, r.text
    evidence = r.json()["requirements"]["evidence"]
    assert evidence["pre_seconds"] == 10, "по умолчанию пишем 10 секунд до нарушения (ТЗ §16: 5–10)"
    assert evidence["post_seconds"] == 8

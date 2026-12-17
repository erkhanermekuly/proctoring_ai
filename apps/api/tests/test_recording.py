"""Полная запись попытки: по умолчанию выключена — записываются только клипы инцидентов (ADR-002).

При SESSION_RECORDING_ENABLED=true: фрагменты kind=RECORDING, список для проверяющего, отделение
от клипов; выключение настройки останавливает запись и у идущих попыток.
"""

import hashlib
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient

from app.config import get_settings
from app.timeutils import utc_now
from tests.conftest import bearer
from tests.helpers import assign, create_published_exam, iso, start_session

WEBM_HEADER = b"\x1a\x45\xdf\xa3"


@pytest.fixture
def full_recording(monkeypatch: pytest.MonkeyPatch) -> None:
    """Полная запись включена на сервере (SESSION_RECORDING_ENABLED=true)."""
    monkeypatch.setattr(get_settings(), "session_recording_enabled", True)


def segment(index: int, body: bytes, key: str | None = None) -> dict:
    now = utc_now()
    return {
        "idempotency_key": key or f"rec-segment-{index:04d}",
        "media_type": "video/webm",
        "codec": "vp8,opus",
        "sha256": hashlib.sha256(body).hexdigest(),
        "size_bytes": len(body),
        "duration_ms": 60_000,
        "started_at": iso(now - timedelta(seconds=60 * (3 - index))),
        "ended_at": iso(now - timedelta(seconds=60 * (2 - index))),
        "segment_index": index,
    }


def test_only_incidents_are_recorded_by_default(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    """Без явной настройки попытка не пишется целиком: фрагменты отклоняются, клипы — нет."""
    assert get_settings().session_recording_enabled is False
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    session_id = start_session(client, student_tokens, assignment)["session_id"]
    detail = client.get(f"/api/v1/sessions/{session_id}", headers=bearer(student_tokens)).json()
    assert detail["proctoring"]["full_recording"] is False

    body = WEBM_HEADER + b"segment"
    rejected = client.post(
        f"/api/v1/sessions/{session_id}/recording",
        headers=bearer(student_tokens),
        json=segment(0, body),
    )
    assert rejected.status_code == 409, rejected.text
    assert rejected.json()["detail"]["code"] == "RECORDING_DISABLED"
    listed = client.get(f"/api/v1/sessions/{session_id}/recording", headers=bearer(teacher_tokens))
    assert listed.status_code == 200 and listed.json() == []


def test_disabling_recording_stops_attempts_in_progress(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Попытка началась при включённой записи; после выключения на сервере фрагменты не
    принимаются, а клиент узнаёт об этом из GET /sessions/{id}."""
    monkeypatch.setattr(get_settings(), "session_recording_enabled", True)
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    session_id = start_session(client, student_tokens, assignment)["session_id"]
    detail = client.get(f"/api/v1/sessions/{session_id}", headers=bearer(student_tokens)).json()
    assert detail["proctoring"]["full_recording"] is True
    body = WEBM_HEADER + b"segment-0"
    created = client.post(
        f"/api/v1/sessions/{session_id}/recording",
        headers=bearer(student_tokens),
        json=segment(0, body),
    )
    assert created.status_code == 201, created.text

    monkeypatch.setattr(get_settings(), "session_recording_enabled", False)
    detail = client.get(f"/api/v1/sessions/{session_id}", headers=bearer(student_tokens)).json()
    assert detail["proctoring"]["full_recording"] is False
    rejected = client.post(
        f"/api/v1/sessions/{session_id}/recording",
        headers=bearer(student_tokens),
        json=segment(1, WEBM_HEADER + b"segment-1"),
    )
    assert rejected.status_code == 409, rejected.text
    assert rejected.json()["detail"]["code"] == "RECORDING_DISABLED"


def test_recording_segments_upload_and_list(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    full_recording: None,
) -> None:
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    session_id = start_session(client, student_tokens, assignment)["session_id"]
    detail = client.get(f"/api/v1/sessions/{session_id}", headers=bearer(student_tokens)).json()
    assert detail["proctoring"]["full_recording"] is True
    assert detail["proctoring"]["recording_video_bps"] > 0

    ids = []
    for index in range(2):
        body = WEBM_HEADER + f"segment-{index}".encode()
        created = client.post(
            f"/api/v1/sessions/{session_id}/recording",
            headers=bearer(student_tokens),
            json=segment(index, body),
        )
        assert created.status_code == 201, created.text
        assert created.json()["kind"] == "RECORDING"
        assert created.json()["segment_index"] == index
        replay = client.post(
            f"/api/v1/sessions/{session_id}/recording",
            headers=bearer(student_tokens),
            json=segment(index, body),
        )
        assert replay.status_code == 200 and replay.json()["id"] == created.json()["id"]
        uploaded = client.put(
            f"/api/v1/sessions/{session_id}/evidence/{created.json()['id']}/content",
            headers={**bearer(student_tokens), "Content-Type": "video/webm"},
            content=body,
        )
        assert uploaded.status_code == 204, uploaded.text
        ids.append(created.json()["id"])

    pending_body = WEBM_HEADER + b"not-uploaded"
    pending = client.post(
        f"/api/v1/sessions/{session_id}/recording",
        headers=bearer(student_tokens),
        json=segment(2, pending_body),
    )
    assert pending.status_code == 201

    listed = client.get(f"/api/v1/sessions/{session_id}/recording", headers=bearer(teacher_tokens))
    assert listed.status_code == 200, listed.text
    assert [item["id"] for item in listed.json()] == ids  # только загруженные, по времени
    clips = client.get(f"/api/v1/sessions/{session_id}/evidence", headers=bearer(teacher_tokens))
    assert clips.json() == []  # фрагменты записи не смешиваются с клипами событий
    url = client.post(
        f"/api/v1/sessions/{session_id}/evidence/{ids[0]}/download-url",
        headers=bearer(teacher_tokens),
    )
    assert url.status_code == 200 and url.json()["url"].startswith("/api/v1/media/")

    student_list = client.get(
        f"/api/v1/sessions/{session_id}/recording", headers=bearer(student_tokens)
    )
    assert student_list.status_code == 403


def test_recording_rejects_wrong_owner_and_mismatch(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    full_recording: None,
) -> None:
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    session_id = start_session(client, student_tokens, assignment)["session_id"]
    body = WEBM_HEADER + b"segment"
    teacher_attempt = client.post(
        f"/api/v1/sessions/{session_id}/recording",
        headers=bearer(teacher_tokens),
        json=segment(0, body),
    )
    assert teacher_attempt.status_code == 403
    created = client.post(
        f"/api/v1/sessions/{session_id}/recording",
        headers=bearer(student_tokens),
        json=segment(0, body, key="rec-dup-0001"),
    )
    assert created.status_code == 201
    mismatch = client.post(
        f"/api/v1/sessions/{session_id}/recording",
        headers=bearer(student_tokens),
        json=segment(0, body + b"x", key="rec-dup-0001"),
    )
    assert mismatch.status_code == 409

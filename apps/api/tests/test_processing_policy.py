import pytest
from fastapi import HTTPException

from app.config import get_settings
from app.models import ExamSession
from app.processing_policy import require_server_media
from tests.conftest import bearer


def test_local_origin_rejects_reference_at_first_login(client, student_tokens, monkeypatch):
    monkeypatch.setattr(get_settings(), "processing_profile", "LOCAL_ONLY")
    policy = client.get("/api/v1/processing-policy")
    assert policy.json() == {"profile": "LOCAL_ONLY"}
    assert policy.headers["cache-control"] == "no-store"
    response = client.put(
        "/api/v1/account/face-reference",
        headers=bearer(student_tokens),
        content=b"synthetic",
    )
    assert response.status_code == 403
    assert response.json()["detail"]["code"] == "MEDIA_DISABLED"


@pytest.mark.parametrize("profile", ["LOCAL_ONLY", "unsupported"])
def test_frozen_profile_blocks_media_after_server_setting_changes(profile, monkeypatch):
    monkeypatch.setattr(get_settings(), "processing_profile", "SERVER_ASSISTED")
    with pytest.raises(HTTPException) as error:
        require_server_media(ExamSession(processing_profile=profile))
    assert error.value.status_code == 403
    assert error.value.detail["code"] == "MEDIA_DISABLED"


def test_local_event_replay_and_closed_schema(
    client, student_tokens, teacher_tokens, session_factory
):
    from tests.helpers_proctoring import run, running_session

    sid = running_session(client, teacher_tokens, student_tokens)["session_id"]

    async def freeze():
        async with session_factory() as db:
            session = await db.get(ExamSession, sid)
            session.processing_profile = "LOCAL_ONLY"
            session.policy_version = "local-1"
            await db.commit()

    run(freeze())
    headers = bearer(student_tokens)
    path = f"/api/v1/sessions/{sid}/events"
    payload = dict(
        client_id="evt-1",
        seq=1,
        event_type="TAB_HIDDEN",
        offset_ms=0,
        duration_ms=0,
        model_version="browser-1",
        policy_version="local-1",
    )
    first = client.post(path, headers=headers, json=payload)
    assert first.status_code == 200, first.text
    replay = client.post(path, headers=headers, json=payload)
    assert replay.json()["accepted"] == 0
    assert replay.json()["event_ids"] == first.json()["event_ids"]
    assert client.post(path, headers=headers, json={**payload, "duration_ms": 1}).status_code == 409
    assert (
        client.post(path, headers=headers, json={**payload, "transcript": "synthetic"}).status_code
        == 422
    )
    assert (
        client.post(
            path, headers=headers, json={**payload, "model_version": "free text"}
        ).status_code
        == 422
    )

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

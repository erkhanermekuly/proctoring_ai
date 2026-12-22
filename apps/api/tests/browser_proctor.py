"""Opt-in Chromium run of the proctor's screens for a HYBRID_IDENTITY attempt (HYB-05, H05).

Same variables as browser_local_only.py; build the bundle with VITE_DEV_INSTANCE=true, otherwise
the assistant A05/A06/A11 is not part of it. The attempt is synthetic and made over the API: a
staff member confirms the identity, then the on-device check is interrupted and a phone is seen.

What is checked: the monitor asks for the document and the mark removes the request; the review
shows who confirmed the identity and when; a missing recording is explained by the policy and no
live video is offered; the assistant raises no false question; the page uses no camera or WebRTC.
"""

import os
from pathlib import Path

import pytest

from app.main import app
from app.studies.api import router
from tests.browser_local_only import NEEDED, drive
from tests.test_hybrid_monitoring import confirm_in_person, send, start
from tests.test_hybrid_policy import hybrid_attempt, media_off  # noqa: F401 - fixture


@pytest.mark.skipif(
    not all(os.environ.get(name) for name in NEEDED),
    reason="Opt-in Docker and Chromium run. See docs/operations/local-only-network.md",
)
def test_browser_proctor(
    client,
    admin_tokens,
    proctor_tokens,
    teacher_tokens,
    student_tokens,
    media_off,  # noqa: F811
    session_factory,
    monkeypatch,
    tmp_path,
):
    from app.config import get_settings

    monkeypatch.setattr(get_settings(), "studies_enabled", True)
    if not any("/studies/agents/observations" in getattr(r, "path", "") for r in app.routes):
        app.include_router(router, prefix="/api/v1")
    created, _ = hybrid_attempt(
        client, admin_tokens, teacher_tokens, student_tokens, session_factory
    )
    sid = created["id"]
    confirm_in_person(client, proctor_tokens, sid)
    start(client, student_tokens, sid)
    send(client, student_tokens, sid, 1, "PHONE_DETECTED")
    send(client, student_tokens, sid, 2, "IDENTITY_UNAVAILABLE")

    out = Path(os.environ.get("PHD_OUT") or tmp_path / "out") / "proctor"
    out.mkdir(parents=True, exist_ok=True)
    capture, received = drive(client, proctor_tokens, out, "proctor", script="proctor-session.cjs")
    texts = capture["texts"]
    assert "Student A" in texts["panel"] and "not a violation" in texts["panel"]
    # The mark needs the confirmation of the staff member.
    assert texts["locked"] == "true"
    rechecks = [item for item in received if item[1].endswith("/identity-hybrid/recheck")]
    assert [item[3] for item in rechecks] == [b'{"document_checked":true}']
    assert "confirmed by a staff member in person by ID" in texts["header"]
    assert "ID checked again by a staff member" in texts["header"]
    assert "was interrupted" not in texts["header"]
    assert "Video is not required by the policy" in texts["player"] and texts["live"] == "0"
    assistant = texts["assistant"]
    assert "Its absence is not a gap" in assistant
    assert assistant.count("video not required by policy") == 2
    for question in ("lack evidence", "another check", "not reach the server", "after that?"):
        assert question not in assistant
    assert capture["media"] == []
    # /ready answers 503 here: the test application has no external services.
    failed = [item for item in capture["http"] if item["status"] >= 500]
    assert {item["path"] for item in failed} <= {"/api/v1/ready"}

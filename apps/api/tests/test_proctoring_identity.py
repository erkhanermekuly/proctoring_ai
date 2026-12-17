"""Проверка личности (фаза B): детали liveness, сигнатура, решение REJECTED и пересъёмка."""

import base64
import hashlib
import json

from fastapi.testclient import TestClient
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.broker import MemoryBroker, student_channel
from app.models import IdentityCheck
from app.timeutils import utc_now
from tests.conftest import bearer
from tests.helpers_proctoring import JPEG, add_staff, run, running_session

DETAILS = {
    "liveness": {
        "challenge": "turn-left-right",
        "passed": False,
        "duration_ms": 9000,
        "attempts": 2,
        "reason": "TIMEOUT",
    },
    "quality": 0.912345,
    "faces": 1,
    "confidence": 0.97,
    "model_version": "mediapipe-blazeface-short-range-f16@b4578f35",
}


def encoded(details: dict) -> str:
    return base64.urlsafe_b64encode(json.dumps(details).encode()).decode().rstrip("=")


def capture(client: TestClient, tokens: dict[str, str], session_id: str, **headers: str):  # noqa: ANN201
    return client.put(
        f"/api/v1/sessions/{session_id}/identity-check",
        headers={
            **bearer(tokens),
            "Content-Type": "image/jpeg",
            "X-Content-Sha256": hashlib.sha256(JPEG).hexdigest(),
            **headers,
        },
        content=JPEG,
    )


def review(
    client: TestClient, tokens: dict[str, str], session_id: str, check_id: str, decision: str
):  # noqa: ANN201
    return client.post(
        f"/api/v1/sessions/{session_id}/identity-checks/{check_id}/review",
        headers=bearer(tokens),
        json={"decision": decision, "rationale": "Сверено с фото в документе"},
    )


def test_details_signature_and_rejection_before_start(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    proctor_tokens: dict[str, str],
) -> None:
    info = running_session(client, teacher_tokens, student_tokens, requires_identity_check=True)
    session_id = info["session_id"]
    add_staff(client, teacher_tokens, info["exam_id"], "proctor-a", "PROCTOR")
    bad_header = capture(client, student_tokens, session_id, **{"X-Identity-Details": "%%%"})
    assert bad_header.status_code == 422
    assert bad_header.json()["detail"]["code"] == "IDENTITY_DETAILS_INVALID"
    not_image = client.put(
        f"/api/v1/sessions/{session_id}/identity-check",
        headers={**bearer(student_tokens), "Content-Type": "image/jpeg"},
        content=b"GIF89a-not-a-jpeg",
    )
    assert not_image.status_code == 415
    captured = capture(
        client, student_tokens, session_id, **{"X-Identity-Details": encoded(DETAILS)}
    )
    assert captured.status_code == 200, captured.text
    assert captured.json()["status"] == "READY"
    [check] = client.get(
        f"/api/v1/sessions/{session_id}/identity-checks", headers=bearer(proctor_tokens)
    ).json()
    assert check["details"]["liveness"]["passed"] is False
    assert check["details"]["liveness"]["reason"] == "TIMEOUT"
    assert check["details"]["quality"] == 0.9123
    rejected = review(client, proctor_tokens, session_id, check["id"], "REJECTED")
    assert rejected.status_code == 200, rejected.text
    assert rejected.json()["review_rationale"] == "Сверено с фото в документе"
    assert review(client, proctor_tokens, session_id, check["id"], "VERIFIED").status_code == 409
    # До старта отклонённый снимок возвращает сессию к шагу проверки личности.
    blocked = client.post(f"/api/v1/sessions/{session_id}/start", headers=bearer(student_tokens))
    assert blocked.status_code == 409
    status = client.get(
        f"/api/v1/me/sessions/{session_id}/identity-status", headers=bearer(student_tokens)
    ).json()
    assert status == {**status, "status": "REJECTED", "recapture_required": True}
    assert capture(client, student_tokens, session_id).json()["status"] == "READY"
    rows = client.get(
        f"/api/v1/exams/{info['exam_id']}/sessions", headers=bearer(proctor_tokens)
    ).json()
    assert rows[0]["identity_status"] == "CAPTURED"


def test_rejection_during_exam_requests_recapture(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    proctor_tokens: dict[str, str],
    broker: MemoryBroker,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    info = running_session(client, teacher_tokens, student_tokens, requires_identity_check=True)
    session_id = info["session_id"]
    add_staff(client, teacher_tokens, info["exam_id"], "proctor-a", "PROCTOR")
    assert capture(client, student_tokens, session_id).status_code == 200
    assert (
        client.post(
            f"/api/v1/sessions/{session_id}/start", headers=bearer(student_tokens)
        ).status_code
        == 200
    )
    # Во время экзамена без решения REJECTED повторная съёмка не нужна.
    assert capture(client, student_tokens, session_id).status_code == 409
    [check] = client.get(
        f"/api/v1/sessions/{session_id}/identity-checks", headers=bearer(proctor_tokens)
    ).json()
    assert review(client, proctor_tokens, session_id, check["id"], "REJECTED").status_code == 200
    notices = [
        message["payload"]["code"]
        for channel, message in broker.published
        if channel == student_channel(session_id) and message["type"] == "session.notice"
    ]
    assert notices == ["IDENTITY_RECAPTURE_REQUIRED"]
    rows = client.get(
        f"/api/v1/exams/{info['exam_id']}/sessions", headers=bearer(proctor_tokens)
    ).json()
    assert rows[0]["identity_status"] == "REJECTED"
    recaptured = capture(client, student_tokens, session_id)
    assert recaptured.status_code == 200
    assert recaptured.json()["status"] == "IN_PROGRESS"
    checks = client.get(
        f"/api/v1/sessions/{session_id}/identity-checks", headers=bearer(proctor_tokens)
    ).json()
    assert [item["status"] for item in checks] == ["REJECTED", "CAPTURED"]

    async def delete_capture() -> None:
        async with session_factory() as db:
            await db.execute(
                update(IdentityCheck)
                .where(IdentityCheck.id == checks[1]["id"])
                .values(deleted_at=utc_now())
            )
            await db.commit()

    run(delete_capture())
    deleted = review(client, proctor_tokens, session_id, checks[1]["id"], "VERIFIED")
    assert deleted.status_code == 409
    assert deleted.json()["detail"]["code"] == "IDENTITY_CHECK_DELETED"

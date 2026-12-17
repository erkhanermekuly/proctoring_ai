import asyncio
import hashlib
from datetime import timedelta

from fastapi.testclient import TestClient
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.evidence_retention import purge_expired_identity_checks
from app.models import IdentityCheck
from app.timeutils import utc_now
from tests.conftest import FakeStorage, bearer
from tests.helpers import assign, create_published_exam, start_session

JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 64 + b"\xff\xd9"


def test_identity_check_flow(
    client: TestClient,
    teacher_tokens: dict[str, str],
    proctor_tokens: dict[str, str],
    student_tokens: dict[str, str],
    storage: FakeStorage,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    exam = create_published_exam(client, teacher_tokens, requires_identity_check=True)
    assignment_id = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    client.post(
        f"/api/v1/exams/{exam['exam_id']}/staff",
        headers=bearer(teacher_tokens),
        json={"user_ids": ["proctor-a"], "role": "PROCTOR"},
    )
    checked = start_session(client, student_tokens, assignment_id)
    session_id = checked["session_id"]
    assert checked["status"] == "IDENTITY_CHECK"

    blocked = client.post(f"/api/v1/sessions/{session_id}/start", headers=bearer(student_tokens))
    assert blocked.status_code == 409
    assert blocked.json()["detail"]["code"] == "IDENTITY_CHECK_REQUIRED"

    wrong_type = client.put(
        f"/api/v1/sessions/{session_id}/identity-check",
        headers={**bearer(student_tokens), "Content-Type": "text/plain"},
        content=b"hello",
    )
    assert wrong_type.status_code == 415
    tampered = client.put(
        f"/api/v1/sessions/{session_id}/identity-check",
        headers={
            **bearer(student_tokens),
            "Content-Type": "image/jpeg",
            "X-Content-Sha256": "0" * 64,
        },
        content=JPEG,
    )
    assert tampered.status_code == 422

    captured = client.put(
        f"/api/v1/sessions/{session_id}/identity-check",
        headers={
            **bearer(student_tokens),
            "Content-Type": "image/jpeg",
            "X-Content-Sha256": hashlib.sha256(JPEG).hexdigest(),
        },
        content=JPEG,
    )
    assert captured.status_code == 200, captured.text
    assert captured.json()["status"] == "READY"
    prefix = f"tenant/org-a/exam/{exam['exam_id']}/session/{session_id}/"
    assert any(key.startswith(prefix) and "/identity/" in key for key in storage.objects)

    started = client.post(f"/api/v1/sessions/{session_id}/start", headers=bearer(student_tokens))
    assert started.status_code == 200
    assert started.json()["status"] == "IN_PROGRESS"

    # Снимки — биометрия: доступ только с identity.review, у преподавателя его нет.
    assert (
        client.get(
            f"/api/v1/sessions/{session_id}/identity-checks", headers=bearer(teacher_tokens)
        ).status_code
        == 403
    )
    listed = client.get(
        f"/api/v1/sessions/{session_id}/identity-checks", headers=bearer(proctor_tokens)
    )
    assert listed.status_code == 200, listed.text
    check = listed.json()[0]
    assert check["status"] == "CAPTURED"
    assert check["sha256"] == hashlib.sha256(JPEG).hexdigest()
    url = client.post(
        f"/api/v1/sessions/{session_id}/identity-checks/{check['id']}/download-url",
        headers=bearer(proctor_tokens),
    )
    assert url.status_code == 200
    photo = client.get(url.json()["url"])
    assert photo.status_code == 200
    assert photo.content == JPEG
    assert photo.headers["content-type"] == "image/jpeg"
    reviewed = client.post(
        f"/api/v1/sessions/{session_id}/identity-checks/{check['id']}/review",
        headers=bearer(proctor_tokens),
        json={"decision": "VERIFIED", "rationale": "Совпадает с документом"},
    )
    assert reviewed.status_code == 200
    assert reviewed.json()["status"] == "VERIFIED"
    assert reviewed.json()["reviewed_by"] == "proctor-a"

    async def expire_and_purge() -> tuple[int, bool]:
        async with session_factory() as db:
            await db.execute(update(IdentityCheck).values(expires_at=utc_now() - timedelta(days=1)))
            await db.commit()
            removed = await purge_expired_identity_checks(db, storage)
            row = await db.scalar(select(IdentityCheck))
            return removed, row.deleted_at is not None

    assert asyncio.run(expire_and_purge()) == (1, True)
    assert storage.removed and storage.removed[0].startswith("tenant/org-a/exam/")

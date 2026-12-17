import asyncio
import csv
import io
from datetime import timedelta

from fastapi.testclient import TestClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.models import IdentityCheck, IdentityCheckStatus
from app.timeutils import utc_now
from tests.conftest import bearer
from tests.helpers_proctoring import running_session


def test_session_report_shows_identity_and_termination(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    info = running_session(client, teacher_tokens, student_tokens)
    session_id = info["session_id"]

    async def add_checks() -> None:
        now = utc_now()
        async with session_factory() as db:
            for index, status in enumerate(
                (IdentityCheckStatus.REJECTED, IdentityCheckStatus.VERIFIED)
            ):
                db.add(
                    IdentityCheck(
                        organization_id="org-a",
                        session_id=session_id,
                        user_id="student-a",
                        method="PHOTO",
                        status=status,
                        object_key=f"identity/{session_id}/{index}.jpg",
                        media_type="image/jpeg",
                        sha256="0" * 64,
                        size_bytes=10,
                        created_at=now + timedelta(seconds=index),
                        expires_at=now + timedelta(days=1),
                    )
                )
            await db.commit()

    asyncio.run(add_checks())
    reason = "Нарушение подтверждено проктором во время экзамена."
    terminated = client.post(
        f"/api/v1/sessions/{session_id}/terminate",
        headers=bearer(teacher_tokens),
        json={"reason": reason},
    )
    assert terminated.status_code == 200, terminated.text

    report = client.get(f"/api/v1/reports/sessions/{session_id}", headers=bearer(teacher_tokens))
    assert report.status_code == 200, report.text
    body = report.json()
    assert body["status"] == "TERMINATED"
    assert body["identity_status"] == "VERIFIED"  # последний снимок
    assert body["termination_reason"] == reason
    assert body["terminated_by_name"]

    exported = client.get(
        f"/api/v1/reports/exams/{info['exam_id']}/export.csv", headers=bearer(teacher_tokens)
    )
    assert exported.status_code == 200
    rows = list(csv.DictReader(io.StringIO(exported.text.lstrip("﻿"))))
    assert rows[0]["identity_status"] == "VERIFIED"
    assert rows[0]["termination_reason"] == reason

"""Административное возобновление попытки (ТЗ §11): только с обоснованием и аудитом."""

import asyncio

from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.models import AuditLog
from tests.conftest import bearer
from tests.helpers_proctoring import add_staff, running_session

REASON = {"reason": "Сбой компьютера студента подтверждён дежурным инженером.", "minutes": 15}


def answer(client: TestClient, tokens: dict[str, str], info: dict, value: str, version: int):  # noqa: ANN201
    return client.patch(
        f"/api/v1/sessions/{info['session_id']}/answers",
        headers=bearer(tokens),
        json={
            "question_id": info["question_id"],
            "value": value,
            "expected_version": version,
            "idempotency_key": f"reopen-answer-{version:04d}",
        },
    )


def test_completed_attempt_is_reopened_with_audit_and_regraded(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    info = running_session(client, teacher_tokens, student_tokens)
    session_id = info["session_id"]
    assert answer(client, student_tokens, info, info["wrong_option_id"], 0).status_code == 200
    submitted = client.post(f"/api/v1/sessions/{session_id}/submit", headers=bearer(student_tokens))
    assert submitted.status_code == 200
    # После сдачи ответ изменить нельзя.
    assert answer(client, student_tokens, info, info["correct_option_id"], 1).status_code == 409

    url = f"/api/v1/sessions/{session_id}/reopen"
    assert client.post(url, headers=bearer(student_tokens), json=REASON).status_code == 403
    short = client.post(url, headers=bearer(teacher_tokens), json={**REASON, "reason": "сбой"})
    assert short.status_code == 422
    reopened = client.post(url, headers=bearer(teacher_tokens), json=REASON)
    assert reopened.status_code == 200, reopened.text
    assert reopened.json()["status"] == "IN_PROGRESS"
    assert reopened.json()["server_deadline"].endswith("Z")
    again = client.post(url, headers=bearer(teacher_tokens), json=REASON)
    assert again.status_code == 409
    assert again.json()["detail"]["code"] == "SESSION_NOT_REOPENABLE"

    assert answer(client, student_tokens, info, info["correct_option_id"], 1).status_code == 200
    resubmitted = client.post(
        f"/api/v1/sessions/{session_id}/submit", headers=bearer(student_tokens)
    )
    assert resubmitted.status_code == 200
    report = client.get(f"/api/v1/reports/sessions/{session_id}", headers=bearer(teacher_tokens))
    assert report.json()["score_earned"] == 1

    async def audit() -> tuple[dict, dict]:
        async with session_factory() as db:
            row = (
                await db.execute(
                    select(AuditLog.old_values, AuditLog.new_values).where(
                        AuditLog.action == "session.reopened", AuditLog.object_id == session_id
                    )
                )
            ).one()
            return row[0], row[1]

    old_values, new_values = asyncio.run(audit())
    assert old_values["status"] == "COMPLETED"
    assert old_values["score_earned"] == 0
    assert new_values["reason"] == REASON["reason"]
    assert new_values["minutes"] == 15


def test_proctor_staff_cannot_reopen_and_running_attempt_is_rejected(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    proctor_tokens: dict[str, str],
) -> None:
    info = running_session(client, teacher_tokens, student_tokens)
    add_staff(client, teacher_tokens, info["exam_id"], "proctor-a", "PROCTOR")
    url = f"/api/v1/sessions/{info['session_id']}/reopen"
    running = client.post(url, headers=bearer(teacher_tokens), json=REASON)
    assert running.status_code == 409
    assert running.json()["detail"]["code"] == "SESSION_NOT_REOPENABLE"
    client.post(f"/api/v1/sessions/{info['session_id']}/submit", headers=bearer(student_tokens))
    assert client.post(url, headers=bearer(proctor_tokens), json=REASON).status_code == 403

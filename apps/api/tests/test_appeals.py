"""Incident lifecycle: CONFIRMED → APPEALED → RESOLVED с отдельным решением комиссии."""

import asyncio
from datetime import timedelta

from fastapi.testclient import TestClient
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.models import ProctoringIncident
from app.timeutils import utc_now
from tests.conftest import bearer, login
from tests.helpers import assign, create_published_exam, event, start_session


def test_student_appeals_confirmed_incident_and_committee_resolves(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment_id = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    session_id = start_session(client, student_tokens, assignment_id)["session_id"]
    client.post(
        f"/api/v1/sessions/{session_id}/events",
        headers=bearer(student_tokens),
        json={"events": [event(1, "PHONE_DETECTED", source="client_ai", confidence=0.9)]},
    )
    incident_id = client.get(
        f"/api/v1/sessions/{session_id}/incidents", headers=bearer(teacher_tokens)
    ).json()[0]["id"]

    # Пока сессия идёт и инцидент не подтверждён, студент его не видит.
    assert (
        client.get(
            f"/api/v1/me/sessions/{session_id}/incidents", headers=bearer(student_tokens)
        ).json()
        == []
    )
    too_early = client.post(
        f"/api/v1/incidents/{incident_id}/appeal",
        headers=bearer(student_tokens),
        json={"rationale": "Телефон лежал выключенным на столе."},
    )
    assert too_early.status_code == 409

    client.post(f"/api/v1/sessions/{session_id}/submit", headers=bearer(student_tokens))
    confirmed = client.post(
        f"/api/v1/incidents/{incident_id}/review",
        headers=bearer(teacher_tokens),
        json={
            "decision": "CONFIRMED",
            "rationale": "Телефон в руках на протяжении 12 секунд.",
            "idempotency_key": "confirm-0001",
        },
    )
    assert confirmed.status_code == 200
    visible = client.get(
        f"/api/v1/me/sessions/{session_id}/incidents", headers=bearer(student_tokens)
    ).json()
    assert [item["status"] for item in visible] == ["CONFIRMED"]
    assert "confidence" not in visible[0]
    # Срок подачи апелляции = срок хранения записи (по умолчанию 14 дней после решения).
    assert visible[0]["appeal_until"] is not None

    other_student = login(client, "student-a2@example.edu")
    assert (
        client.post(
            f"/api/v1/incidents/{incident_id}/appeal",
            headers=bearer(other_student),
            json={"rationale": "Чужая попытка апелляции."},
        ).status_code
        == 404
    )
    appealed = client.post(
        f"/api/v1/incidents/{incident_id}/appeal",
        headers=bearer(student_tokens),
        json={"rationale": "Телефон лежал выключенным на столе."},
    )
    assert appealed.status_code == 200
    assert appealed.json()["status"] == "APPEALED"

    # Преподаватель не рассматривает апелляции, комиссия — да.
    assert (
        client.post(
            f"/api/v1/incidents/{incident_id}/resolve",
            headers=bearer(teacher_tokens),
            json={
                "decision": "UPHELD",
                "rationale": "Недостаточно оснований.",
                "idempotency_key": "resolve-0001",
            },
        ).status_code
        == 403
    )
    committee = login(client, "committee-a@example.edu")
    payload = {
        "decision": "OVERTURNED",
        "rationale": "На записи телефон не используется.",
        "idempotency_key": "resolve-0001",
    }
    resolved = client.post(
        f"/api/v1/incidents/{incident_id}/resolve", headers=bearer(committee), json=payload
    )
    assert resolved.status_code == 200, resolved.text
    assert resolved.json()["status"] == "RESOLVED"
    assert resolved.json()["decision"] == "OVERTURNED"
    replay = client.post(
        f"/api/v1/incidents/{incident_id}/resolve", headers=bearer(committee), json=payload
    )
    assert replay.status_code == 200
    assert replay.json()["decision"] == "OVERTURNED"
    history = client.get(
        f"/api/v1/sessions/{session_id}/incidents", headers=bearer(teacher_tokens)
    ).json()[0]
    assert history["status"] == "RESOLVED"
    assert history["events"][0]["event_type"] == "PHONE_DETECTED"


def test_appeal_is_refused_after_the_retention_window(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment_id = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    session_id = start_session(client, student_tokens, assignment_id)["session_id"]
    client.post(
        f"/api/v1/sessions/{session_id}/events",
        headers=bearer(student_tokens),
        json={"events": [event(1, "PHONE_DETECTED", source="client_ai", confidence=0.9)]},
    )
    incident_id = client.get(
        f"/api/v1/sessions/{session_id}/incidents", headers=bearer(teacher_tokens)
    ).json()[0]["id"]
    assert (
        client.post(
            f"/api/v1/sessions/{session_id}/submit", headers=bearer(student_tokens)
        ).status_code
        == 200
    )
    confirmed = client.post(
        f"/api/v1/incidents/{incident_id}/review",
        headers=bearer(teacher_tokens),
        json={
            "decision": "CONFIRMED",
            "rationale": "Телефон в руках виден отчётливо.",
            "idempotency_key": "confirm-window-0001",
        },
    )
    assert confirmed.status_code == 200, confirmed.text

    async def backdate() -> None:
        async with session_factory() as db:
            await db.execute(
                update(ProctoringIncident)
                .where(ProctoringIncident.id == incident_id)
                .values(updated_at=utc_now() - timedelta(days=15))
            )
            await db.commit()

    asyncio.run(backdate())
    visible = client.get(
        f"/api/v1/me/sessions/{session_id}/incidents", headers=bearer(student_tokens)
    ).json()
    assert visible[0]["appeal_until"] < utc_now().isoformat()
    late = client.post(
        f"/api/v1/incidents/{incident_id}/appeal",
        headers=bearer(student_tokens),
        json={"rationale": "Прошу пересмотреть, телефон был выключен."},
    )
    assert late.status_code == 409, late.text
    assert late.json()["detail"]["code"] == "APPEAL_WINDOW_CLOSED"

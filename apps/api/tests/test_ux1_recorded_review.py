"""Режим RECORDED_REVIEW (ТЗ §5): без живого проктора, инциденты — после экзамена.

Пока попытка идёт, сообщения, ручные инциденты, эскалация и досрочное завершение отклоняются
(409 LIVE_PROCTORING_DISABLED), решение по инциденту — 409 REVIEW_AFTER_EXAM; проверка личности
остаётся доступной (она открывает старт). После завершения попытки review, эскалация и ручной
инцидент работают как обычно. Режим виден в строке монитора (proctoring_mode).
"""

import hashlib

from fastapi.testclient import TestClient

from tests.conftest import bearer
from tests.helpers import event
from tests.helpers_proctoring import JPEG, add_staff, post_events, running_session

RATIONALE = "Решение принято по записи и событиям инцидента."


def capture(client: TestClient, tokens: dict[str, str], session_id: str):  # noqa: ANN201
    return client.put(
        f"/api/v1/sessions/{session_id}/identity-check",
        headers={
            **bearer(tokens),
            "Content-Type": "image/jpeg",
            "X-Content-Sha256": hashlib.sha256(JPEG).hexdigest(),
        },
        content=JPEG,
    )


def review_identity(
    client: TestClient, tokens: dict[str, str], session_id: str, check_id: str, decision: str
):  # noqa: ANN201
    return client.post(
        f"/api/v1/sessions/{session_id}/identity-checks/{check_id}/review",
        headers=bearer(tokens),
        json={"decision": decision, "rationale": "Сверено с фото в документе"},
    )


def activate_policy(client: TestClient, admin_tokens: dict[str, str], mode: str) -> None:
    created = client.post(
        "/api/v1/policies",
        headers=bearer(admin_tokens),
        json={"name": f"Policy {mode}", "mode": mode},
    )
    assert created.status_code == 201, created.text
    activated = client.post(
        f"/api/v1/policies/{created.json()['id']}/activate", headers=bearer(admin_tokens)
    )
    assert activated.status_code == 200, activated.text


def error_code(response) -> str:  # noqa: ANN001
    return response.json()["detail"]["code"]


def monitor_row(client: TestClient, tokens: dict[str, str], exam_id: str) -> dict:
    rows = client.get(f"/api/v1/exams/{exam_id}/sessions", headers=bearer(tokens))
    assert rows.status_code == 200, rows.text
    return rows.json()[0]


def review_incident(
    client: TestClient, tokens: dict[str, str], incident_id: str, method: str, key: str
):  # noqa: ANN201
    return client.request(
        method,
        f"/api/v1/incidents/{incident_id}/review",
        headers=bearer(tokens),
        json={"decision": "INCONCLUSIVE", "rationale": RATIONALE, "idempotency_key": key},
    )


def test_recorded_review_blocks_live_actions_until_the_exam_ends(
    client: TestClient,
    admin_tokens: dict[str, str],
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    proctor_tokens: dict[str, str],
) -> None:
    activate_policy(client, admin_tokens, "RECORDED_REVIEW")
    info = running_session(client, teacher_tokens, student_tokens, requires_identity_check=True)
    session_id, exam_id = info["session_id"], info["exam_id"]
    add_staff(client, teacher_tokens, exam_id, "proctor-a", "PROCTOR")
    assert monitor_row(client, proctor_tokens, exam_id)["proctoring_mode"] == "RECORDED_REVIEW"

    # Проверка личности не относится к живому наблюдению: она открывает старт попытки.
    assert capture(client, student_tokens, session_id).json()["status"] == "READY"
    [check] = client.get(
        f"/api/v1/sessions/{session_id}/identity-checks", headers=bearer(proctor_tokens)
    ).json()
    verified = review_identity(client, proctor_tokens, session_id, check["id"], "VERIFIED")
    assert verified.status_code == 200, verified.text
    started = client.post(f"/api/v1/sessions/{session_id}/start", headers=bearer(student_tokens))
    assert started.status_code == 200, started.text

    assert post_events(client, student_tokens, session_id, event(1)).status_code == 200
    [incident] = client.get(
        f"/api/v1/sessions/{session_id}/incidents", headers=bearer(proctor_tokens)
    ).json()
    assert incident["status"] == "NEEDS_REVIEW" and incident["reviewable"] is True

    live_actions = {
        "message": client.post(
            f"/api/v1/sessions/{session_id}/messages",
            headers=bearer(proctor_tokens),
            json={"body": "Пожалуйста, вернитесь к экзамену."},
        ),
        "manual": client.post(
            f"/api/v1/sessions/{session_id}/incidents",
            headers=bearer(proctor_tokens),
            json={"title": "Посторонний в кадре", "severity": "medium", "note": ""},
        ),
        "escalate": client.post(
            f"/api/v1/incidents/{incident['id']}/escalate",
            headers=bearer(proctor_tokens),
            json={"to": "COMMITTEE", "note": "Нужна оценка комиссии"},
        ),
        "terminate": client.post(
            f"/api/v1/sessions/{session_id}/terminate",
            headers=bearer(teacher_tokens),
            json={"reason": "Подтверждённое серьёзное нарушение"},
        ),
    }
    for name, response in live_actions.items():
        assert response.status_code == 409, (name, response.text)
        assert error_code(response) == "LIVE_PROCTORING_DISABLED", name
        assert response.json()["detail"]["mode"] == "RECORDED_REVIEW"
    for method, key in (("POST", "recorded-review-1"), ("PATCH", "recorded-review-2")):
        early = review_incident(client, proctor_tokens, incident["id"], method, key)
        assert early.status_code == 409, early.text
        assert error_code(early) == "REVIEW_AFTER_EXAM"
    messages = client.get(
        f"/api/v1/sessions/{session_id}/messages", headers=bearer(proctor_tokens)
    ).json()
    assert messages == []

    submitted = client.post(f"/api/v1/sessions/{session_id}/submit", headers=bearer(student_tokens))
    assert submitted.status_code == 200, submitted.text
    assert monitor_row(client, proctor_tokens, exam_id)["status"] == "COMPLETED"

    # После экзамена: решение, эскалация и ручной инцидент по записи доступны.
    reviewed = review_incident(client, proctor_tokens, incident["id"], "PATCH", "recorded-review-3")
    assert reviewed.status_code == 200, reviewed.text
    assert reviewed.json()["status"] == "INCONCLUSIVE"
    escalated = client.post(
        f"/api/v1/incidents/{incident['id']}/escalate",
        headers=bearer(proctor_tokens),
        json={"to": "COMMITTEE", "note": "Нужна оценка комиссии"},
    )
    assert escalated.status_code == 200, escalated.text
    manual = client.post(
        f"/api/v1/sessions/{session_id}/incidents",
        headers=bearer(proctor_tokens),
        json={"title": "Эпизод по записи", "severity": "low", "note": ""},
    )
    assert manual.status_code == 201, manual.text
    # Сообщения и завершение для завершённой попытки невозможны при любом режиме.
    late_message = client.post(
        f"/api/v1/sessions/{session_id}/messages",
        headers=bearer(proctor_tokens),
        json={"body": "Сообщение после экзамена"},
    )
    assert late_message.status_code == 409 and error_code(late_message) == "SESSION_NOT_ACTIVE"


def test_live_modes_keep_live_controls(
    client: TestClient,
    admin_tokens: dict[str, str],
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
) -> None:
    activate_policy(client, admin_tokens, "FULL_AI")
    info = running_session(client, teacher_tokens, student_tokens)
    session_id = info["session_id"]
    assert monitor_row(client, teacher_tokens, info["exam_id"])["proctoring_mode"] == "FULL_AI"
    assert post_events(client, student_tokens, session_id, event(1)).status_code == 200
    [incident] = client.get(
        f"/api/v1/sessions/{session_id}/incidents", headers=bearer(teacher_tokens)
    ).json()
    message = client.post(
        f"/api/v1/sessions/{session_id}/messages",
        headers=bearer(teacher_tokens),
        json={"body": "Пожалуйста, вернитесь к экзамену."},
    )
    assert message.status_code == 201, message.text
    reviewed = review_incident(client, teacher_tokens, incident["id"], "POST", "full-ai-review")
    assert reviewed.status_code == 200, reviewed.text


def test_monitor_row_defaults_to_hybrid_without_policy(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    info = running_session(client, teacher_tokens, student_tokens)
    assert monitor_row(client, teacher_tokens, info["exam_id"])["proctoring_mode"] == "HYBRID"

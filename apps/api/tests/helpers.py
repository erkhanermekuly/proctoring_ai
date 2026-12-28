"""Общие шаги сценариев: экзамен, назначение, запуск сессии."""

from datetime import timedelta

from fastapi.testclient import TestClient

from app.timeutils import utc_now
from tests.conftest import bearer


def iso(value) -> str:  # noqa: ANN001
    return value.isoformat().replace("+00:00", "Z")


def create_published_exam(
    client: TestClient,
    teacher_tokens: dict[str, str],
    *,
    starts_in: timedelta = timedelta(minutes=-5),
    ends_in: timedelta = timedelta(hours=2),
    duration_minutes: int = 60,
    requires_identity_check: bool = False,
    max_attempts: int = 1,
    with_essay: bool = True,
    results_visibility: str | None = None,
) -> dict:
    bank = client.post(
        "/api/v1/question-banks",
        headers=bearer(teacher_tokens),
        json={"name": f"Bank {utc_now().timestamp()}", "description": "Core questions"},
    )
    assert bank.status_code == 201, bank.text
    question = client.post(
        "/api/v1/questions",
        headers=bearer(teacher_tokens),
        json={
            "bank_id": bank.json()["id"],
            "question_type": "SINGLE_CHOICE",
            "prompt": "2 + 2 = ?",
            "options": [{"text": "3"}, {"text": "4"}],
            "correct_answer": 1,
            "points": 1,
            "tags": ["arithmetic"],
        },
    )
    assert question.status_code == 201, question.text
    # Канонический формат: студент отвечает id варианта, correct_answer — позиция (1 → «4»).
    options = sorted(question.json()["options"], key=lambda option: option["position"])
    question_ids = [question.json()["id"]]
    essay_id = None
    if with_essay:
        essay = client.post(
            "/api/v1/questions",
            headers=bearer(teacher_tokens),
            json={
                "bank_id": bank.json()["id"],
                "question_type": "ESSAY",
                "prompt": "Explain your solution",
                "points": 2,
            },
        )
        assert essay.status_code == 201, essay.text
        essay_id = essay.json()["id"]
        question_ids.append(essay_id)
    now = utc_now()
    exam = client.post(
        "/api/v1/exams",
        headers=bearer(teacher_tokens),
        json={
            "title": "Mathematics Exam",
            "starts_at": iso(now + starts_in),
            "ends_at": iso(now + ends_in),
            "duration_minutes": duration_minutes,
            "max_attempts": max_attempts,
            "randomize_questions": True,
            "randomize_options": True,
            "question_ids": question_ids,
            "requires_screen_share": False,
            "requires_identity_check": requires_identity_check,
            **({"results_visibility": results_visibility} if results_visibility else {}),
        },
    )
    assert exam.status_code == 201, exam.text
    exam_id = exam.json()["id"]
    published = client.post(f"/api/v1/exams/{exam_id}/publish", headers=bearer(teacher_tokens))
    assert published.status_code == 200, published.text
    return {
        "exam_id": exam_id,
        "question_id": question.json()["id"],
        "essay_id": essay_id,
        "bank_id": bank.json()["id"],
        "option_ids": [option["id"] for option in options],
        "correct_option_id": options[1]["id"],
        "wrong_option_id": options[0]["id"],
    }


def option_ids(client: TestClient, teacher_tokens: dict[str, str], question_id: str) -> list[str]:
    """id вариантов вопроса в авторском порядке (для ответов в каноническом формате)."""
    response = client.get(f"/api/v1/questions/{question_id}", headers=bearer(teacher_tokens))
    assert response.status_code == 200, response.text
    options = sorted(response.json()["options"], key=lambda option: option["position"])
    return [option["id"] for option in options]


def assign(
    client: TestClient, teacher_tokens: dict[str, str], exam_id: str, student_id: str
) -> str:
    assigned = client.post(
        f"/api/v1/exams/{exam_id}/assignments",
        headers=bearer(teacher_tokens),
        json={"student_ids": [student_id]},
    )
    assert assigned.status_code == 201, assigned.text
    return assigned.json()[0]["id"]


def start_session(client: TestClient, student_tokens: dict[str, str], assignment_id: str) -> dict:
    session = client.post(
        "/api/v1/sessions", headers=bearer(student_tokens), json={"assignment_id": assignment_id}
    )
    assert session.status_code == 201, session.text
    session_id = session.json()["id"]
    consent = client.post(
        f"/api/v1/sessions/{session_id}/consent",
        headers=bearer(student_tokens),
        json={"accepted": True, "policy_version": "1.0"},
    )
    assert consent.status_code == 204, consent.text
    checked = client.post(
        f"/api/v1/sessions/{session_id}/system-check",
        headers=bearer(student_tokens),
        json={
            "camera": True,
            "microphone": True,
            "screen_share": False,
            "browser_supported": True,
            "network_ok": True,
            "performance_ok": True,
            "details": {"source": "test"},
        },
    )
    assert checked.status_code == 200, checked.text
    if checked.json()["status"] == "READY":
        started = client.post(
            f"/api/v1/sessions/{session_id}/start", headers=bearer(student_tokens)
        )
        assert started.status_code == 200, started.text
        return {"session_id": session_id, **started.json()}
    return {"session_id": session_id, **checked.json()}


def event(sequence: int, event_type: str = "TAB_HIDDEN", **extra) -> dict:
    return {
        "sequence_number": sequence,
        "event_type": event_type,
        "source": "browser",
        "started_at": iso(utc_now()),
        "payload": {},
        **extra,
    }

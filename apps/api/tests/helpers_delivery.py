"""Сценарии сдачи экзамена (F2b): вопросы всех типов в канонических форматах, экзамен,
назначение, запуск попытки и прямые правки БД для настроек, которые API авторинга может
ещё не принимать (выборка, приспособления, видимость результатов)."""

import asyncio
from datetime import timedelta
from typing import Any

from fastapi.testclient import TestClient
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.models import Exam, ExamAssignment, ExamSession
from app.timeutils import utc_now
from tests.conftest import bearer
from tests.helpers import assign, iso

# Тип → тело POST /questions (канонические форматы: docs/api/contracts.md).
QUESTION_BODIES: dict[str, dict[str, Any]] = {
    "SINGLE_CHOICE": {
        "prompt": "2 + 2 = ?",
        "options": [{"text": "3"}, {"text": "4"}, {"text": "5"}],
        "correct_answer": 1,
    },
    "MULTIPLE_CHOICE": {
        "prompt": "Pick the primes",
        "options": [{"text": "2"}, {"text": "4"}, {"text": "5"}],
        "correct_answer": [0, 2],
    },
    "TRUE_FALSE": {"prompt": "The Earth orbits the Sun", "correct_answer": True},
    "ORDERING": {
        "prompt": "Ascending order",
        "options": [{"text": "1"}, {"text": "2"}, {"text": "3"}, {"text": "4"}],
        "correct_answer": [0, 1, 2, 3],
    },
    "MATCHING": {
        "prompt": "Country and capital",
        "options": [{"text": "Kazakhstan"}, {"text": "France"}, {"text": "Japan"}],
        "content": {"targets": ["Astana", "Paris", "Tokyo"]},
        "correct_answer": [0, 1, 2],
    },
    "NUMERIC": {
        "prompt": "Pi to two decimals",
        "content": {"tolerance": 0.01},
        "correct_answer": 3.14,
    },
    "FILL_IN_THE_BLANK": {
        "prompt": "Water is ___",
        "content": {"case_sensitive": False},
        "correct_answer": "H2O",
    },
    "SHORT_TEXT": {"prompt": "Capital of Kazakhstan"},
    "ESSAY": {"prompt": "Explain academic integrity"},
    "IMAGE_FILE": {"prompt": "Upload your drawing"},
}


def create_bank(client: TestClient, tokens: dict[str, str]) -> str:
    bank = client.post(
        "/api/v1/question-banks",
        headers=bearer(tokens),
        json={"name": f"Delivery bank {utc_now().timestamp()}"},
    )
    assert bank.status_code == 201, bank.text
    return bank.json()["id"]


def create_question(
    client: TestClient, tokens: dict[str, str], bank_id: str, question_type: str, **override: Any
) -> dict[str, Any]:
    body = {
        "bank_id": bank_id,
        "question_type": question_type,
        "points": 1,
        **QUESTION_BODIES[question_type],
        **override,
    }
    created = client.post("/api/v1/questions", headers=bearer(tokens), json=body)
    assert created.status_code == 201, created.text
    return created.json()


def create_exam(
    client: TestClient,
    tokens: dict[str, str],
    question_ids: list[str],
    *,
    starts_in: timedelta = timedelta(minutes=-5),
    ends_in: timedelta = timedelta(hours=2),
    duration_minutes: int = 60,
    randomize_questions: bool = False,
    randomize_options: bool = False,
    max_attempts: int = 1,
    results_visibility: str | None = None,
) -> str:
    now = utc_now()
    exam = client.post(
        "/api/v1/exams",
        headers=bearer(tokens),
        json={
            **({"results_visibility": results_visibility} if results_visibility else {}),
            "title": "Delivery exam",
            "starts_at": iso(now + starts_in),
            "ends_at": iso(now + ends_in),
            "duration_minutes": duration_minutes,
            "max_attempts": max_attempts,
            "randomize_questions": randomize_questions,
            "randomize_options": randomize_options,
            "question_ids": question_ids,
            "requires_camera": False,
            "requires_microphone": False,
            "requires_screen_share": False,
            "requires_identity_check": False,
        },
    )
    assert exam.status_code == 201, exam.text
    exam_id = exam.json()["id"]
    published = client.post(f"/api/v1/exams/{exam_id}/publish", headers=bearer(tokens))
    assert published.status_code == 200, published.text
    return exam_id


def run_db(factory: async_sessionmaker[AsyncSession], *statements: Any) -> None:
    async def run() -> None:
        async with factory() as db:
            for statement in statements:
                await db.execute(statement)
            await db.commit()

    asyncio.run(run())


def set_exam(factory: async_sessionmaker[AsyncSession], exam_id: str, **values: Any) -> None:
    run_db(factory, update(Exam).where(Exam.id == exam_id).values(**values))


def set_assignment(
    factory: async_sessionmaker[AsyncSession], assignment_id: str, **values: Any
) -> None:
    run_db(
        factory, update(ExamAssignment).where(ExamAssignment.id == assignment_id).values(**values)
    )


def set_session(factory: async_sessionmaker[AsyncSession], session_id: str, **values: Any) -> None:
    run_db(factory, update(ExamSession).where(ExamSession.id == session_id).values(**values))


def load_session(factory: async_sessionmaker[AsyncSession], session_id: str) -> ExamSession:
    async def run() -> ExamSession:
        async with factory() as db:
            session = await db.scalar(select(ExamSession).where(ExamSession.id == session_id))
            assert session is not None
            return session

    return asyncio.run(run())


def open_session(client: TestClient, tokens: dict[str, str], assignment_id: str) -> str:
    created = client.post(
        "/api/v1/sessions", headers=bearer(tokens), json={"assignment_id": assignment_id}
    )
    assert created.status_code == 201, created.text
    return created.json()["id"]


def make_ready(client: TestClient, tokens: dict[str, str], session_id: str) -> None:
    consent = client.post(
        f"/api/v1/sessions/{session_id}/consent",
        headers=bearer(tokens),
        json={"accepted": True, "policy_version": "1.0"},
    )
    assert consent.status_code == 204, consent.text
    checked = client.post(
        f"/api/v1/sessions/{session_id}/system-check",
        headers=bearer(tokens),
        json={
            "camera": True,
            "microphone": True,
            "screen_share": True,
            "browser_supported": True,
            "network_ok": True,
            "performance_ok": True,
        },
    )
    assert checked.status_code == 200, checked.text
    assert checked.json()["status"] == "READY", checked.text


def start(client: TestClient, tokens: dict[str, str], session_id: str) -> dict[str, Any]:
    make_ready(client, tokens, session_id)
    started = client.post(f"/api/v1/sessions/{session_id}/start", headers=bearer(tokens))
    assert started.status_code == 200, started.text
    return started.json()


def running_exam(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    types: list[str],
    **exam_options: Any,
) -> dict[str, Any]:
    """Опубликованный экзамен с вопросами указанных типов и запущенная попытка student-a."""
    bank_id = create_bank(client, teacher_tokens)
    questions = {kind: create_question(client, teacher_tokens, bank_id, kind) for kind in types}
    exam_id = create_exam(
        client, teacher_tokens, [question["id"] for question in questions.values()], **exam_options
    )
    assignment_id = assign(client, teacher_tokens, exam_id, "student-a")
    session_id = open_session(client, student_tokens, assignment_id)
    started = start(client, student_tokens, session_id)
    return {
        "exam_id": exam_id,
        "assignment_id": assignment_id,
        "session_id": session_id,
        "questions": questions,
        "started": started,
    }


def detail(client: TestClient, tokens: dict[str, str], session_id: str) -> dict[str, Any]:
    response = client.get(f"/api/v1/sessions/{session_id}", headers=bearer(tokens))
    assert response.status_code == 200, response.text
    return response.json()


def student_question(detail_json: dict[str, Any], question_id: str) -> dict[str, Any]:
    return next(item for item in detail_json["exam"]["questions"] if item["id"] == question_id)


def autosave(
    client: TestClient,
    tokens: dict[str, str],
    session_id: str,
    question_id: str,
    value: Any,
    *,
    key: str,
    expected_version: int = 0,
):  # noqa: ANN201
    return client.patch(
        f"/api/v1/sessions/{session_id}/answers",
        headers=bearer(tokens),
        json={
            "question_id": question_id,
            "value": value,
            "expected_version": expected_version,
            "idempotency_key": key,
        },
    )

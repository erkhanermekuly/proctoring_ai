"""Шаги сценариев авторинга, проверки и отчётов (F2a): вопросы всех типов в канонических
форматах, экзамен, назначение, попытка и ответы через API."""

import asyncio
from datetime import timedelta
from typing import Any

from fastapi.testclient import TestClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.timeutils import utc_now
from tests.conftest import bearer
from tests.helpers import assign, iso, start_session

# Тело POST /questions по типу (correct_answer — позиции вариантов / индексы целей).
QUESTIONS: dict[str, dict[str, Any]] = {
    "SINGLE_CHOICE": {
        "prompt": "2 + 2 = ?",
        "options": [{"text": "3"}, {"text": "4"}, {"text": "5"}],
        "correct_answer": 1,
    },
    "MULTIPLE_CHOICE": {
        "prompt": "Простые числа",
        "options": [{"text": "2"}, {"text": "4"}, {"text": "5"}],
        "correct_answer": [0, 2],
    },
    "TRUE_FALSE": {"prompt": "The Earth orbits the Sun", "correct_answer": True},
    "ORDERING": {
        "prompt": "Ascending order",
        "options": [{"text": "3"}, {"text": "1"}, {"text": "2"}],
        "correct_answer": [1, 2, 0],
    },
    "MATCHING": {
        "prompt": "Country → capital",
        "options": [{"text": "Kazakhstan"}, {"text": "France"}],
        "content": {"targets": ["Paris", "Astana", "Rome"]},
        "correct_answer": [1, 0],
    },
    "NUMERIC": {"prompt": "Pi", "content": {"tolerance": 0.01}, "correct_answer": 3.14},
    "FILL_IN_THE_BLANK": {
        "prompt": "Water is ___",
        "content": {"case_sensitive": False},
        "correct_answer": ["H2O", "вода"],
    },
    "SHORT_TEXT": {"prompt": "Capital of Kazakhstan"},
    "ESSAY": {"prompt": "Explain academic integrity"},
    "IMAGE_FILE": {"prompt": "Upload a drawing"},
}
AUTO_TYPES = [
    "SINGLE_CHOICE",
    "MULTIPLE_CHOICE",
    "TRUE_FALSE",
    "ORDERING",
    "MATCHING",
    "NUMERIC",
    "FILL_IN_THE_BLANK",
]


def make_bank(client: TestClient, tokens: dict[str, str], name: str | None = None) -> str:
    response = client.post(
        "/api/v1/question-banks",
        headers=bearer(tokens),
        json={"name": name or f"Bank {utc_now().timestamp()}"},
    )
    assert response.status_code == 201, response.text
    return response.json()["id"]


def make_question(
    client: TestClient, tokens: dict[str, str], bank_id: str, question_type: str, **override: Any
) -> dict[str, Any]:
    body = {"bank_id": bank_id, "question_type": question_type, "points": 2}
    body.update(QUESTIONS[question_type])
    body.update(override)
    response = client.post("/api/v1/questions", headers=bearer(tokens), json=body)
    assert response.status_code == 201, response.text
    return response.json()


def make_exam(
    client: TestClient,
    tokens: dict[str, str],
    question_ids: list[str],
    *,
    publish: bool = True,
    **fields: Any,
) -> dict[str, Any]:
    now = utc_now()
    body = {
        "title": "Authoring exam",
        "starts_at": iso(now - timedelta(minutes=5)),
        "ends_at": iso(now + timedelta(hours=3)),
        "duration_minutes": 60,
        "question_ids": question_ids,
        "requires_camera": False,
        "requires_microphone": False,
        "requires_screen_share": False,
        "requires_identity_check": False,
        **fields,
    }
    response = client.post("/api/v1/exams", headers=bearer(tokens), json=body)
    assert response.status_code == 201, response.text
    exam = response.json()
    if publish:
        published = client.post(f"/api/v1/exams/{exam['id']}/publish", headers=bearer(tokens))
        assert published.status_code == 200, published.text
        exam = published.json()
    return exam


def correct_value(question: dict[str, Any]) -> Any:
    """Верный ответ студента в каноническом формате по вопросу из ответа API автора."""
    options = sorted(question["options"], key=lambda option: option["position"])
    ids = [option["id"] for option in options]
    correct = question["correct_answer_json"]
    kind = question["question_type"]
    if kind == "SINGLE_CHOICE":
        return ids[correct]
    if kind in {"MULTIPLE_CHOICE", "ORDERING"}:
        return [ids[position] for position in correct]
    if kind == "MATCHING":
        return {ids[position]: target for position, target in enumerate(correct)}
    if kind == "FILL_IN_THE_BLANK":
        return f"  {correct[-1].upper()} " if isinstance(correct, list) else correct
    return correct


def wrong_value(question: dict[str, Any]) -> Any:
    options = sorted(question["options"], key=lambda option: option["position"])
    ids = [option["id"] for option in options]
    correct = question["correct_answer_json"]
    kind = question["question_type"]
    if kind == "SINGLE_CHOICE":
        return ids[(correct + 1) % len(ids)]
    if kind == "MULTIPLE_CHOICE":
        return [ids[correct[0]]]
    if kind == "ORDERING":
        return list(reversed([ids[position] for position in correct]))
    if kind == "MATCHING":
        return {option_id: 2 for option_id in ids}
    if kind == "TRUE_FALSE":
        return not correct
    if kind == "NUMERIC":
        return correct + 1
    return "wrong"


def save(
    client: TestClient,
    tokens: dict[str, str],
    session_id: str,
    question_id: str,
    value: Any,
    key: str,
    expected_version: int = 0,
):  # noqa: ANN201
    response = client.patch(
        f"/api/v1/sessions/{session_id}/answers",
        headers=bearer(tokens),
        json={
            "question_id": question_id,
            "value": value,
            "expected_version": expected_version,
            "idempotency_key": key,
        },
    )
    assert response.status_code == 200, response.text
    return response


def run_attempt(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    exam_id: str,
    student_id: str,
    answers: dict[str, Any],
    *,
    submit: bool = True,
) -> str:
    """Назначение, запуск попытки, ответы и (по умолчанию) сдача; возвращает id сессии."""
    assignment_id = assign(client, teacher_tokens, exam_id, student_id)
    session_id = start_session(client, student_tokens, assignment_id)["session_id"]
    for index, (question_id, value) in enumerate(answers.items()):
        save(
            client, student_tokens, session_id, question_id, value, f"ans-{student_id}-{index:04d}"
        )
    if submit:
        submitted = client.post(
            f"/api/v1/sessions/{session_id}/submit", headers=bearer(student_tokens)
        )
        assert submitted.status_code == 200, submitted.text
    return session_id


def run_db(factory: async_sessionmaker[AsyncSession], *items: Any) -> None:
    """Добавляет ORM-объекты (например, группы) напрямую в БД."""

    async def run() -> None:
        async with factory() as db:
            for item in items:
                db.add(item)
                await db.flush()
            await db.commit()

    asyncio.run(run())


PNG_BYTES = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00"
    b"\x1f\x15\xc4\x89\x00\x00\x00\rIDATx\x9cc\xf8\xff\xff?\x00\x05\xfe\x02\xfe\xa7\x35\x81"
    b"\x84\x00\x00\x00\x00IEND\xaeB`\x82"
)

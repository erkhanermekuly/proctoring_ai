"""ИИ-генерация вопросов банка и экзамен «по предмету» (живая связь с банком)."""

import asyncio
import json
import random
from collections.abc import Iterator

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.config import get_settings
from app.models import ExamSession, QuestionGenerationJob
from app.question_generation import GenerationError, parse_questions, run_job
from tests.conftest import bearer
from tests.helpers import assign, start_session
from tests.helpers_exams import make_bank, make_exam, make_question


@pytest.fixture
def ai_enabled(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    monkeypatch.setenv("AI_QUESTIONS_BASE_URL", "http://llm.test/v1")
    monkeypatch.setenv("AI_QUESTIONS_BATCH_SIZE", "3")
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


def model_reply(questions: list[dict]) -> httpx.Response:
    content = json.dumps({"questions": questions}, ensure_ascii=False)
    return httpx.Response(200, json={"choices": [{"message": {"content": content}}]})


def generated(index: int, correct: int = 0) -> dict:
    return {
        "prompt": f"Вопрос номер {index} по теме?",
        "options": [f"Ответ {index}-{letter}" for letter in "abcd"],
        "correct": correct,
    }


def test_parse_questions_keeps_only_valid_items() -> None:
    content = (
        "```json\n"
        + json.dumps(
            {
                "questions": [
                    generated(1, correct=2),
                    {**generated(2), "options": ["a", "b", "c"]},  # не 4 варианта
                    {**generated(3), "options": ["a", "A ", "b", "c"]},  # повтор варианта
                    {**generated(4), "correct": 7},  # номер вне диапазона
                    {**generated(5), "correct": "1"},  # номер строкой — допустим
                    {
                        "question": "Альтернативный ключ вопроса?",
                        "options": list("wxyz"),
                        "answer": 3,
                    },
                ]
            }
        )
        + "\n```"
    )
    parsed = parse_questions(content)
    assert [item.prompt for item in parsed] == [
        "Вопрос номер 1 по теме?",
        "Вопрос номер 5 по теме?",
        "Альтернативный ключ вопроса?",
    ]
    assert [item.correct for item in parsed] == [2, 1, 3]
    with pytest.raises(GenerationError):
        parse_questions("I cannot help with that")


def test_generation_disabled_without_model(
    client: TestClient, teacher_tokens: dict[str, str]
) -> None:
    bank_id = make_bank(client, teacher_tokens)
    state = client.get(
        f"/api/v1/question-banks/{bank_id}/generation", headers=bearer(teacher_tokens)
    )
    assert state.status_code == 200 and state.json()["enabled"] is False
    response = client.post(
        f"/api/v1/question-banks/{bank_id}/generation",
        headers=bearer(teacher_tokens),
        json={"topic": "SQL", "count": 10},
    )
    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "AI_GENERATION_DISABLED"


def test_generation_job_fills_bank_and_linked_exam(
    client: TestClient,
    teacher_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
    ai_enabled: None,
) -> None:
    bank_id = make_bank(client, teacher_tokens)
    existing = make_question(
        client, teacher_tokens, bank_id, "SINGLE_CHOICE", prompt="Вопрос номер 1 по теме?"
    )
    exam = make_exam(client, teacher_tokens, [], publish=False, question_bank_id=bank_id)
    assert [question["id"] for question in exam["questions"]] == [existing["id"]]

    started = client.post(
        f"/api/v1/question-banks/{bank_id}/generation",
        headers=bearer(teacher_tokens),
        json={"topic": "Реляционные базы данных", "count": 5, "language": "ru"},
    )
    assert started.status_code == 202, started.text
    job = started.json()
    assert job["status"] == "PENDING" and job["requested"] == 5
    again = client.post(
        f"/api/v1/question-banks/{bank_id}/generation",
        headers=bearer(teacher_tokens),
        json={"topic": "SQL", "count": 5},
    )
    assert again.status_code == 409

    prompts: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        prompts.append(body["messages"][1]["content"])
        if len(prompts) == 1:
            # Повтор вопроса из банка и негодный вопрос отбрасываются.
            return model_reply([generated(1), generated(2, correct=1), {"prompt": "?"}])
        if len(prompts) == 2:
            return httpx.Response(500)
        return model_reply([generated(index) for index in range(3, 9)])

    transport = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    asyncio.run(run_job(job["id"], get_settings(), client=transport, rng=random.Random(7)))  # noqa: S311

    assert "Реляционные базы данных" in prompts[0]
    assert "Вопрос номер 1 по теме?" in prompts[0]  # модель просят не повторять банк
    state = client.get(
        f"/api/v1/question-banks/{bank_id}/generation", headers=bearer(teacher_tokens)
    )
    assert state.json()["enabled"] is True
    latest = state.json()["jobs"][0]
    assert latest["status"] == "DONE" and latest["created_count"] == 5

    listed = client.get(
        f"/api/v1/question-banks/{bank_id}/questions", headers=bearer(teacher_tokens)
    ).json()
    ai_questions = [item for item in listed if "ai" in (item["tags_json"] or [])]
    assert len(ai_questions) == 5
    for item in ai_questions:
        assert item["question_type"] == "SINGLE_CHOICE"
        assert len(item["options"]) == 4
        assert 0 <= item["correct_answer_json"] < 4
    # Живая связь: сгенерированные вопросы уже в экзамене этого предмета.
    detail = client.get(f"/api/v1/exams/{exam['id']}", headers=bearer(teacher_tokens)).json()
    assert len(detail["questions"]) == 6


def test_failed_model_marks_job_failed(
    client: TestClient,
    teacher_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
    ai_enabled: None,
) -> None:
    bank_id = make_bank(client, teacher_tokens)
    job = client.post(
        f"/api/v1/question-banks/{bank_id}/generation",
        headers=bearer(teacher_tokens),
        json={"topic": "Операционные системы", "count": 3},
    ).json()
    transport = httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(503)))
    asyncio.run(run_job(job["id"], get_settings(), client=transport))

    async def load() -> QuestionGenerationJob | None:
        async with session_factory() as db:
            return await db.get(QuestionGenerationJob, job["id"])

    stored = asyncio.run(load())
    assert stored is not None and stored.status == "FAILED" and stored.created_count == 0
    assert "HTTP 503" in (stored.error or "")


def test_bank_exam_follows_bank_and_samples_active_questions(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    bank_id = make_bank(client, teacher_tokens)
    ids = [
        make_question(client, teacher_tokens, bank_id, "SINGLE_CHOICE", prompt=f"Q{index}")["id"]
        for index in range(4)
    ]
    exam = make_exam(
        client, teacher_tokens, [], publish=False, question_bank_id=bank_id, questions_per_attempt=2
    )
    assert exam["question_bank_id"] == bank_id
    assert [question["id"] for question in exam["questions"]] == ids

    deleted = client.delete(f"/api/v1/questions/{ids[0]}", headers=bearer(teacher_tokens))
    assert deleted.status_code == 204
    draft = client.get(f"/api/v1/exams/{exam['id']}", headers=bearer(teacher_tokens)).json()
    assert [question["id"] for question in draft["questions"]] == ids[1:]

    published = client.post(f"/api/v1/exams/{exam['id']}/publish", headers=bearer(teacher_tokens))
    assert published.status_code == 200, published.text
    added = make_question(client, teacher_tokens, bank_id, "SINGLE_CHOICE", prompt="Q-new")
    removed = client.delete(f"/api/v1/questions/{ids[1]}", headers=bearer(teacher_tokens))
    assert removed.status_code == 204
    live = client.get(f"/api/v1/exams/{exam['id']}", headers=bearer(teacher_tokens)).json()
    live_ids = [question["id"] for question in live["questions"]]
    # Опубликованный экзамен: новый вопрос добавлен, удалённый остаётся ради истории попыток.
    assert added["id"] in live_ids and ids[1] in live_ids

    assignment_id = assign(client, teacher_tokens, exam["id"], "student-a")
    session_id = start_session(client, student_tokens, assignment_id)["session_id"]

    async def selected() -> list[str] | None:
        async with session_factory() as db:
            session = await db.scalar(select(ExamSession).where(ExamSession.id == session_id))
            return session.selected_question_ids if session else None

    chosen = asyncio.run(selected())
    assert chosen is not None and len(chosen) == 2
    assert set(chosen) <= {ids[2], ids[3], added["id"]}


def test_exam_rejects_foreign_bank(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    response = client.post(
        "/api/v1/exams",
        headers=bearer(teacher_tokens),
        json={
            "title": "Bank exam",
            "starts_at": "2030-01-01T09:00:00Z",
            "ends_at": "2030-01-01T12:00:00Z",
            "duration_minutes": 60,
            "question_bank_id": "00000000-0000-0000-0000-000000000000",
        },
    )
    assert response.status_code == 404
    assert response.json()["detail"]["code"] == "QUESTION_BANK_NOT_FOUND"

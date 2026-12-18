"""ИИ-генерация вопросов банка и экзамен «по предмету» (живая связь с банком)."""

import asyncio
import json
import logging
import random
from collections.abc import Iterator

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.config import Settings, get_settings
from app.models import ExamSession, QuestionGenerationJob
from app.question_generation import (
    GenerationError,
    build_body,
    check_model,
    parse_questions,
    request_batch,
    run_job,
)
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


class Sleeps(list[float]):
    """Подмена asyncio.sleep: паузы между повторами записываются, а не выдерживаются."""

    async def __call__(self, seconds: float) -> None:
        self.append(seconds)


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
    sleeps = Sleeps()
    asyncio.run(
        run_job(
            job["id"],
            get_settings(),
            client=transport,
            rng=random.Random(7),  # noqa: S311
            sleep=sleeps,
        )
    )
    assert sleeps == [5.0]  # HTTP 500 — пауза перед повтором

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
    # Задание перечисляет созданные вопросы — мастер экзамена добавляет их к себе по мере
    # готовности, не перечитывая банк.
    assert [item["id"] for item in latest["questions"]] and {
        item["id"] for item in latest["questions"]
    } == {item["id"] for item in ai_questions}
    assert all(
        item["question_type"] == "SINGLE_CHOICE" and item["points"] == 1 and item["prompt"]
        for item in latest["questions"]
    )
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
    calls: list[int] = []

    def unavailable(_: httpx.Request) -> httpx.Response:
        calls.append(1)
        return httpx.Response(503)

    transport = httpx.AsyncClient(transport=httpx.MockTransport(unavailable))
    sleeps = Sleeps()
    asyncio.run(run_job(job["id"], get_settings(), client=transport, sleep=sleeps))
    # Недоступность — временная: 5 попыток с растущей паузой.
    assert len(calls) == 5 and sleeps == [5.0, 10.0, 20.0, 40.0]

    async def load() -> QuestionGenerationJob | None:
        async with session_factory() as db:
            return await db.get(QuestionGenerationJob, job["id"])

    stored = asyncio.run(load())
    assert stored is not None and stored.status == "FAILED" and stored.created_count == 0
    assert "HTTP 503" in (stored.error or "")
    assert (stored.error or "").startswith("MODEL_UNAVAILABLE: ")


def test_parse_questions_salvages_cut_off_reply_and_answer_forms() -> None:
    # Модель упёрлась в max_tokens: третий вопрос оборван — берутся два полных.
    full = json.dumps(
        {"questions": [generated(1), generated(2, correct=3), generated(3)]}, ensure_ascii=False
    )
    cut = full[: full.rfind('"options"') + 20]
    parsed = parse_questions(cut)
    assert [item.prompt for item in parsed] == [
        "Вопрос номер 1 по теме?",
        "Вопрос номер 2 по теме?",
    ]
    assert parsed[1].correct == 3
    # Правильный ответ буквой или текстом варианта; неоднозначный — отбрасывается.
    reply = json.dumps(
        {
            "questions": [
                {**generated(4), "correct": "c"},
                {**generated(5), "correct": "Ответ 5-b"},
                {**generated(6), "correct": 1.0},
                {**generated(7), "correct": "нет такого"},
            ]
        },
        ensure_ascii=False,
    )
    assert [(item.prompt[:14], item.correct) for item in parse_questions(reply)] == [
        ("Вопрос номер 4", 2),
        ("Вопрос номер 5", 1),
        ("Вопрос номер 6", 1),
    ]
    with pytest.raises(GenerationError) as failure:
        parse_questions("Извините, не могу составить вопросы.")
    assert failure.value.code == "MODEL_FORMAT"


def test_job_recovers_from_bad_batch_with_smaller_requests(
    client: TestClient,
    teacher_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
    ai_enabled: None,
) -> None:
    """Первая пачка — не JSON; после сбоя пачка уменьшается, после удачи возвращается."""
    bank_id = make_bank(client, teacher_tokens)
    job = client.post(
        f"/api/v1/question-banks/{bank_id}/generation",
        headers=bearer(teacher_tokens),
        json={"topic": "Сети", "count": 3},
    ).json()
    requested: list[int] = []
    counter = iter(range(1, 100))

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        count = (body["max_tokens"] - 200) // 300
        requested.append(count)
        if len(requested) == 1:
            return httpx.Response(200, json={"choices": [{"message": {"content": "no json"}}]})
        return model_reply([generated(next(counter)) for _ in range(count)])

    transport = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    asyncio.run(run_job(job["id"], get_settings(), client=transport))

    async def load() -> QuestionGenerationJob | None:
        async with session_factory() as db:
            return await db.get(QuestionGenerationJob, job["id"])

    stored = asyncio.run(load())
    assert stored is not None and stored.status == "DONE" and stored.created_count == 3
    assert stored.error is None
    assert requested == [3, 1, 2]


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


def alem_settings(**overrides: object) -> Settings:
    values: dict[str, object] = {
        "ai_questions_base_url": "https://llm.example.test/v1",
        "ai_questions_model": "qwen3-8",
        "ai_questions_api_key": "sk-test-secret",
        **overrides,
    }
    return Settings(**values)  # type: ignore[arg-type]


def run_batch(settings: Settings, handler) -> list:  # type: ignore[no-untyped-def]
    async def go() -> list:
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await request_batch(client, settings, "SQL", "ru", 2, [])

    return asyncio.run(go())


def test_request_uses_key_extra_body_and_reasoning_budget() -> None:
    """alem.ai (Qwen3): ключ в Bearer, поля AI_QUESTIONS_EXTRA_BODY в теле, запас на рассуждение."""
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return model_reply([generated(1), generated(2, correct=3)])

    settings = alem_settings(
        ai_questions_extra_body=(
            '{"chat_template_kwargs": {"enable_thinking": false}, "model": "other", "top_p": 0.8}'
        ),
        ai_questions_reasoning_tokens=1000,
    )
    assert len(run_batch(settings, handler)) == 2
    request = seen[0]
    assert str(request.url) == "https://llm.example.test/v1/chat/completions"
    assert request.headers["authorization"] == "Bearer sk-test-secret"
    body = json.loads(request.content)
    assert body["chat_template_kwargs"] == {"enable_thinking": False}
    assert body["top_p"] == 0.8
    assert body["model"] == "qwen3-8"  # model и messages из настройки не заменяются
    assert body["max_tokens"] == 300 * 2 + 200 + 1000
    assert "chat_template_kwargs" not in build_body(alem_settings(), "SQL", "ru", 1, [])


def test_invalid_extra_body_is_a_configuration_error() -> None:
    with pytest.raises(GenerationError) as failure:
        build_body(alem_settings(ai_questions_extra_body="[1, 2]"), "SQL", "ru", 1, [])
    assert failure.value.code == "NOT_CONFIGURED" and failure.value.retryable is False


def test_reasoning_model_replies() -> None:
    """Рассуждение вырезается; ответ, где весь max_tokens ушёл на рассуждение, — понятная ошибка."""
    payload = json.dumps({"questions": [generated(1, correct=1)]}, ensure_ascii=False)
    thinking = '<think>Нужно {составить} вопрос: {"draft": 1}</think>\n' + payload
    assert [item.correct for item in parse_questions(thinking)] == [1]
    with pytest.raises(GenerationError):
        parse_questions('<think>оборвано на полуслове {"questions": [')
    # «<think>» внутри текста вопроса — не рассуждение, ответ не обрезается.
    about_tags = {**generated(9), "prompt": "Что делает тег <think> в ответе модели?"}
    reply = json.dumps({"questions": [about_tags]}, ensure_ascii=False)
    assert [item.prompt for item in parse_questions(reply)] == [about_tags["prompt"]]

    def budget_spent(_: httpx.Request) -> httpx.Response:
        message = {"content": "", "reasoning_content": "We need to write questions..."}
        return httpx.Response(
            200, json={"choices": [{"message": message, "finish_reason": "length"}]}
        )

    with pytest.raises(GenerationError) as failure:
        run_batch(alem_settings(), budget_spent)
    assert failure.value.code == "MODEL_FORMAT" and "reasoning" in failure.value.detail

    def null_content(_: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"choices": [{"message": {"content": None}}]})

    with pytest.raises(GenerationError) as failure:
        run_batch(alem_settings(), null_content)
    assert failure.value.code == "MODEL_FORMAT"


def test_http_failures_are_classified_without_leaking_the_key(
    caplog: pytest.LogCaptureFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Миграционные тесты (alembic.ini → logging.config.fileConfig) отключают уже созданные
    # логгеры на весь прогон pytest, см. tests/test_ops_observability.py.
    monkeypatch.setattr(logging.getLogger("app.question_generation"), "disabled", False)
    caplog.set_level(logging.WARNING, logger="app.question_generation")

    def rejected(_: httpx.Request) -> httpx.Response:
        return httpx.Response(401, json={"error": {"message": "Invalid key sk-test-secret"}})

    with pytest.raises(GenerationError) as failure:
        run_batch(alem_settings(), rejected)
    assert failure.value.code == "MODEL_AUTH" and failure.value.retryable is False
    assert "sk-test-secret" not in caplog.text and "Invalid key ***" in caplog.text

    def limited(_: httpx.Request) -> httpx.Response:
        return httpx.Response(429, headers={"Retry-After": "7"})

    with pytest.raises(GenerationError) as failure:
        run_batch(alem_settings(), limited)
    assert failure.value.code == "MODEL_UNAVAILABLE"
    assert failure.value.retryable is True and failure.value.retry_after == 7.0

    def bad_request(_: httpx.Request) -> httpx.Response:
        return httpx.Response(400, json={"error": {"message": "unknown field"}})

    with pytest.raises(GenerationError) as failure:
        run_batch(alem_settings(), bad_request)
    assert failure.value.code == "MODEL_UNAVAILABLE" and failure.value.retryable is False


def test_rejected_key_stops_job_at_once_and_rate_limit_waits(
    client: TestClient,
    teacher_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
    ai_enabled: None,
) -> None:
    async def load(job_id: str) -> QuestionGenerationJob | None:
        async with session_factory() as db:
            return await db.get(QuestionGenerationJob, job_id)

    bank_id = make_bank(client, teacher_tokens)
    job = client.post(
        f"/api/v1/question-banks/{bank_id}/generation",
        headers=bearer(teacher_tokens),
        json={"topic": "Компиляторы", "count": 2},
    ).json()
    calls: list[int] = []

    def rejected(_: httpx.Request) -> httpx.Response:
        calls.append(1)
        return httpx.Response(403)

    sleeps = Sleeps()
    transport = httpx.AsyncClient(transport=httpx.MockTransport(rejected))
    asyncio.run(run_job(job["id"], get_settings(), client=transport, sleep=sleeps))
    stored = asyncio.run(load(job["id"]))
    assert stored is not None and stored.status == "FAILED"
    assert (stored.error or "").startswith("MODEL_AUTH: ")
    assert calls == [1] and sleeps == []  # ключ не подошёл — повторять бессмысленно

    job = client.post(
        f"/api/v1/question-banks/{bank_id}/generation",
        headers=bearer(teacher_tokens),
        json={"topic": "Компиляторы", "count": 2},
    ).json()
    replies = iter(
        [
            httpx.Response(429, headers={"Retry-After": "3"}),
            model_reply([generated(1), generated(2)]),
        ]
    )
    transport = httpx.AsyncClient(transport=httpx.MockTransport(lambda _: next(replies)))
    asyncio.run(run_job(job["id"], get_settings(), client=transport, sleep=sleeps))
    stored = asyncio.run(load(job["id"]))
    assert stored is not None and stored.status == "DONE" and stored.created_count == 2
    assert sleeps == [3.0]  # пауза, которую попросил сервис


def test_check_model_reports_result(capsys: pytest.CaptureFixture[str]) -> None:
    def handler(_: httpx.Request) -> httpx.Response:
        return model_reply([generated(1, correct=2)])

    async def check(settings: Settings, handler) -> int:  # type: ignore[no-untyped-def]
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await check_model(settings, client=client)

    assert asyncio.run(check(alem_settings(), handler)) == 0
    output = capsys.readouterr().out
    assert "OK in" in output and "* Ответ 1-c" in output and "sk-test-secret" not in output
    assert asyncio.run(check(alem_settings(), lambda _: httpx.Response(401))) == 1
    assert "MODEL_AUTH" in capsys.readouterr().out
    assert asyncio.run(check(alem_settings(ai_questions_base_url=None), handler)) == 1


def test_bank_questions_can_stay_on_the_server(
    client: TestClient,
    teacher_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
    ai_enabled: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """AI_QUESTIONS_SEND_BANK_QUESTIONS=false: вопросы банка не уходят во внешний сервис, но
    повторы с ними всё равно отбрасываются, а модели перечисляются её собственные вопросы."""
    monkeypatch.setenv("AI_QUESTIONS_SEND_BANK_QUESTIONS", "false")
    get_settings.cache_clear()
    bank_id = make_bank(client, teacher_tokens)
    make_question(
        client, teacher_tokens, bank_id, "SINGLE_CHOICE", prompt="Вопрос номер 1 по теме?"
    )
    job = client.post(
        f"/api/v1/question-banks/{bank_id}/generation",
        headers=bearer(teacher_tokens),
        json={"topic": "Сети", "count": 3},
    ).json()
    prompts: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        prompts.append(json.loads(request.content)["messages"][1]["content"])
        if len(prompts) == 1:
            return model_reply([generated(1), generated(2)])  # первый — повтор банка
        return model_reply([generated(3), generated(4)])

    transport = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    asyncio.run(run_job(job["id"], get_settings(), client=transport, sleep=Sleeps()))

    async def load() -> QuestionGenerationJob | None:
        async with session_factory() as db:
            return await db.get(QuestionGenerationJob, job["id"])

    stored = asyncio.run(load())
    assert stored is not None and stored.status == "DONE" and stored.created_count == 3
    assert all("Вопрос номер 1 по теме?" not in prompt for prompt in prompts)
    assert "Вопрос номер 2 по теме?" in prompts[1]  # свой вопрос модели — можно


def test_prompt_keys_ignore_labels_without_losing_algebra_signs():
    from app.question_generation import clean_prompt, prompt_key

    question = "Найдите корни уравнения x² - 4 = 0"
    assert clean_prompt("Текст вопроса: " + question) == question
    for prefix in ("Вопрос 3: ", "Question: ", "Сұрақ мәтіні: ", "Текст вопроса: "):
        assert prompt_key(prefix + question + "?") == prompt_key(question)
    assert prompt_key("Вычислите -3 + 2") != prompt_key("Вычислите 3 + 2")

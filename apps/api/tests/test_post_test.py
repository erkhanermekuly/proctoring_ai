"""Post-test dialogue is independent of official results and the question bank."""

from datetime import timedelta

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import func, select

from app import post_test as module
from app.config import get_settings
from app.main import app
from app.models import ExamSession, Question, StudentAnswer, uuid_str
from app.timeutils import utc_now
from tests.conftest import bearer, login
from tests.helpers import assign, create_published_exam, start_session

SOURCE = "Какой JOIN сохраняет все строки левой таблицы?"
QUESTIONS = [
    "Почему LEFT JOIN используют при поиске отсутствующих совпадений?",
    "Как JOIN работает для таблиц с повторяющимися ключами?",
    "Что произойдёт при JOIN двух пустых таблиц?",
]


def numbered(items):
    return "\n".join(f"{i}. {v}" for i, v in enumerate(items, 1))


def test_exactly_three_grounded_questions():
    sources = [SOURCE] * 3
    assert module.validate(numbered(QUESTIONS), sources, "ru") == QUESTIONS
    for bad in [
        QUESTIONS[:2],
        QUESTIONS + ["Extra?"],
        [SOURCE, *QUESTIONS[1:]],
        [QUESTIONS[0]] * 3,
        [*QUESTIONS[:2], "Как устроено ядро атома?"],
        ["Какой JOIN? Ответ: A", *QUESTIONS[1:]],
        [*QUESTIONS[:2], "Какой JOIN https://example.org?"],
    ]:
        with pytest.raises(ValueError):
            module.validate(numbered(bad), sources, "ru")


def test_multilingual_grounding():
    sources = ["Деректер қорында SQL сұранысы не үшін қолданылады?"] * 3
    with pytest.raises(ValueError):
        module.validate(
            numbered(["SQL қолданыладыDERECTER енгізу қандай?", *QUESTIONS[1:]]), sources, "kk"
        )
    assert "SQL сұранысы" in module.concepts(sources[0])
    assert module.concepts("2 + 2 = ?") == ["2 + 2"]
    assert "«" in module.guided_grammar(sources, "kk")


def test_prompts_languages():
    assert module.language(["What is an SQL JOIN?"]) == "en"
    assert module.language(["Сұраныстағы JOIN қандай қызмет атқарады?"]) == "kk"
    assert module.language([SOURCE]) == "ru"
    assert module.language(["2+2=?"]) == "ru"
    value = module.clean("  <i>Что такое JOIN?</i> student@example.edu https://example.edu/test ")
    assert "JOIN" in value and "example" not in value and "<i>" not in value


@pytest.fixture
def post_api(client, monkeypatch):
    api = FastAPI()
    api.include_router(module.router)
    api.dependency_overrides = app.dependency_overrides.copy()
    monkeypatch.setattr(get_settings(), "post_test_enabled", True)
    with TestClient(api) as http:
        yield http


@pytest.mark.parametrize("reopen", [False, True])
async def test_independent_round(
    post_api, client, teacher_tokens, student_tokens, session_factory, monkeypatch, reopen
):
    test = create_published_exam(client, teacher_tokens, results_visibility="HIDDEN")
    assignment = assign(client, teacher_tokens, test["exam_id"], "student-a")
    sid = start_session(client, student_tokens, assignment)["session_id"]
    auth = bearer(student_tokens)
    path = f"/sessions/{sid}/post-test"

    def view():
        reply = post_api.get(path, headers=auth)
        assert reply.status_code == 200, reply.text
        assert "no-store" in reply.headers["cache-control"]
        return reply.json()

    async with session_factory() as db:
        session = await db.get(ExamSession, sid)
        session.selected_question_ids = [test["question_id"]]
        question = await db.get(Question, test["question_id"])
        question.prompt = SOURCE
        await db.commit()
    assert post_api.get(path, headers=auth).status_code == 409
    assert not await module.process_one()
    assert client.post(f"/api/v1/sessions/{sid}/submit", headers=auth).status_code == 200
    assert view()["state"] == "WAITING"
    for email, slug in [
        ("student-a2@example.edu", "university-a"),
        ("student@example.edu", "university-b"),
    ]:
        assert post_api.get(path, headers=bearer(login(client, email, slug))).status_code == 404
    assert post_api.get(path, headers=bearer(teacher_tokens)).status_code in (403, 404)

    async def scores():
        async with session_factory() as db:
            session = await db.get(ExamSession, sid)
            return (
                session.score_earned,
                session.score_possible,
                session.grading_status,
                session.status,
                session.server_deadline,
                await db.scalar(select(func.count()).select_from(StudentAnswer)),
                await db.scalar(select(func.count()).select_from(Question)),
            )

    before = await scores()
    calls = []

    async def ask(sources, lang, seed, guided=False):
        calls.append(sources)
        assert sources == [SOURCE] * 3 and lang == "ru"
        # A second worker must not take the pending job during model inference.
        assert not await module.process_one()
        return numbered(QUESTIONS)

    monkeypatch.setattr(module, "generate", ask)
    assert await module.process_one()
    assert not await module.process_one()
    assert len(calls) == 1
    current = view()
    assert current["question"] == QUESTIONS[0] and current["number"] == 1
    assert "correct" not in str(current) and "score" not in str(current)
    key = current["id"]
    url = path + "/" + key
    assert post_api.get(url + "/speech/2", headers=auth).status_code == 409
    assert post_api.get(url + "/speech/1", headers=bearer(teacher_tokens)).status_code in (403, 404)
    if reopen:
        async with session_factory() as db:
            session = await db.get(ExamSession, sid)
            session.status = "IN_PROGRESS"
            session.submitted_at = None
            await db.commit()
        assert post_api.get(path, headers=auth).status_code == 409
        assert post_api.get(url + "/speech/1", headers=auth).status_code == 409
        async with session_factory() as db:
            session = await db.get(ExamSession, sid)
            session.status = "COMPLETED"
            session.submitted_at = utc_now() + timedelta(seconds=5)
            await db.commit()
        assert view()["state"] == "WAITING"
        assert await module.process_one()
        assert view()["id"] != key
        assert (
            post_api.post(
                url + "/answers", headers=auth, json={"number": 1, "text": "old"}
            ).status_code
            == 409
        )
        return

    async def voice(text, lang):
        assert text == QUESTIONS[0] and lang == "ru"
        return b"RIFF"

    monkeypatch.setattr(module, "synthesize", voice)
    assert post_api.get(url + "/speech/1", headers=auth).content == b"RIFF"

    def send(n, text, **kw):
        return post_api.post(url + "/answers", headers=auth, json={"number": n, "text": text, **kw})

    assert send(2, "late").status_code == 409
    assert send(1, " ").status_code == 422
    assert send(1, "test", points=2).status_code == 422
    for i, question in enumerate(QUESTIONS, 1):
        observed = view()
        assert observed["number"] == i and observed["question"] == question
        first = send(i, "answer")
        assert first.status_code == 200
        assert send(i, "answer").json() == first.json() == view()
        assert send(i, "modified").status_code == 409
    assert view()["state"] == "DONE" and len(view()["history"]) == 3
    assert send(4, "extra").status_code == 422
    assert before == await scores()
    monkeypatch.setattr(get_settings(), "app_env", "production")
    assert post_api.get(path, headers=auth).json()["state"] == "DONE"
    monkeypatch.setattr(get_settings(), "post_test_enabled", False)
    assert post_api.get(path, headers=auth).status_code == 404
    assert not await module.process_one()


async def test_invalid_model_and_retry(
    post_api, client, teacher_tokens, student_tokens, session_factory, monkeypatch
):
    from app.models import PostTestRound

    test = create_published_exam(client, teacher_tokens, with_essay=False)
    sid = start_session(
        client, student_tokens, assign(client, teacher_tokens, test["exam_id"], "student-a")
    )["session_id"]
    auth = bearer(student_tokens)
    path = f"/sessions/{sid}/post-test"
    assert client.post(f"/api/v1/sessions/{sid}/submit", headers=auth).status_code == 200

    async def bad(*args):
        return "1. foo?"

    monkeypatch.setattr(module, "generate", bad)
    for _ in range(module.AUTO_TRIES):
        assert await module.process_one()
        async with session_factory() as db:
            row = (await db.scalars(select(PostTestRound))).one()
            assert not row.questions
            row.available_at = utc_now() - timedelta(seconds=1)
            await db.commit()
    data = post_api.get(path, headers=auth).json()
    assert data["state"] == "FAILED"
    assert not await module.process_one()
    assert post_api.post(path + "/" + uuid_str() + "/retry", headers=auth).status_code == 409
    assert post_api.post(path + "/" + data["id"] + "/retry", headers=auth).status_code == 200
    assert post_api.get(path, headers=auth).json()["state"] == "WAITING"


@pytest.mark.parametrize("warm", [False, True])
async def test_immediate_start(
    post_api, client, teacher_tokens, student_tokens, session_factory, monkeypatch, warm
):
    test = create_published_exam(client, teacher_tokens, with_essay=False)
    sid = start_session(
        client, student_tokens, assign(client, teacher_tokens, test["exam_id"], "student-a")
    )["session_id"]
    async with session_factory() as db:
        session = await db.get(ExamSession, sid)
        session.selected_question_ids = [test["question_id"]]
        question = await db.get(Question, test["question_id"])
        question.prompt = SOURCE
        await db.commit()
    auth = bearer(student_tokens)
    path = f"/sessions/{sid}/post-test/start"

    class Cache(dict):
        async def mget(self, keys):
            return [dict.get(self, key) for key in keys]

        async def get(self, key):
            return dict.get(self, key)

        async def set(self, key, value, **kwargs):
            self[key] = value.encode()
            return True

    cache = Cache()
    monkeypatch.setattr(module, "get_redis", lambda: cache)

    async def ask(*args):
        return numbered(QUESTIONS)

    monkeypatch.setattr(module, "generate", ask)
    if warm:
        assert await module.prepare_one()
        assert not await module.prepare_one()
    assert post_api.post(path, headers=auth).status_code == 409
    assert client.post(f"/api/v1/sessions/{sid}/submit", headers=auth).status_code == 200
    first = post_api.post(path, headers=auth).json()
    assert first["number"] == 1
    assert first["question"] == (
        QUESTIONS[0] if warm else module.instant_questions([SOURCE] * 3, "ru")[0]
    )
    assert post_api.post(path, headers=auth).json() == first
    assert not await module.process_one()


def test_math_pronunciation():
    from app.neural_voice import pronounce

    assert pronounce("x² + 5 = 9") == "икс в квадрате плюс пять равно девять"
    assert pronounce("уравнения 2x - 10 = 0?") == "уравнения: два икс минус десять равно нулю?"
    assert pronounce("кое-что 3,14") == "кое-что 3,14"


async def test_mic_preview(post_api, client, teacher_tokens, student_tokens, monkeypatch):
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    sid = start_session(
        client, student_tokens, assign(client, teacher_tokens, exam["exam_id"], "student-a")
    )["session_id"]
    path = f"/sessions/{sid}/post-test"
    auth = bearer(student_tokens)
    assert client.post(f"/api/v1/sessions/{sid}/submit", headers=auth).status_code == 200
    first = post_api.post(path + "/start", headers=auth).json()
    url = path + "/" + first["id"]

    def preview(pcm, number=1, headers=auth):
        return post_api.post(
            url + f"/transcribe/{number}",
            headers={**headers, "Content-Type": "application/octet-stream"},
            content=pcm,
        )

    async def mock(pcm, lang):
        return "пример" if any(pcm) else ""

    monkeypatch.setattr(module, "recognize", mock)
    sample = b"aa" * 16000
    assert preview(sample, 2).status_code == 409
    assert preview(sample, headers=bearer(teacher_tokens)).status_code in (403, 404)
    assert (
        preview(sample, headers=bearer(login(client, "student-a2@example.edu"))).status_code == 404
    )
    assert preview(b"").status_code == 422
    assert preview(bytes(32000)).status_code == 422
    assert preview(bytes(960002)).status_code == 413
    result = preview(sample)
    assert result.json() == {"text": "пример"}
    assert "no-store" in result.headers["cache-control"]
    assert post_api.get(path, headers=auth).json() == first
    assert (
        post_api.post(url + "/answers", headers=auth, json={"number": 1, "text": "пример"}).json()[
            "number"
        ]
        == 2
    )
    assert preview(sample).status_code == 409


def test_voice_diction():
    from app.neural_voice import narration

    assert narration("Почему число 5 является решением уравнения 2x - 10 = 0?") == (
        "Почему именно пять является решением уравнения: два икс минус десять равно нулю?"
    )
    assert narration("Значение 0.") == "Значение [[nˈolʲ]]."
    assert "[[" not in narration("[[untrusted]]")

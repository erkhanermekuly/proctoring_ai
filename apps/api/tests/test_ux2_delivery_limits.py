"""GET /sessions/{id}: пределы размеров попытки для клиента студента (``exam.limits``).

Клиент проверяет размер ответа, файла ответа и снимка личности заранее по значениям сервера,
а не по константам в коде; значения совпадают с тем, что сервер действительно проверяет.
"""

import pytest
from fastapi.testclient import TestClient

from app.config import get_settings
from app.schemas import ANSWER_VALUE_MAX_BYTES
from tests.conftest import bearer
from tests.helpers import assign
from tests.helpers_delivery import (
    autosave,
    create_bank,
    create_exam,
    create_question,
    detail,
    open_session,
    running_exam,
    start,
)


def expected_limits() -> dict[str, int]:
    settings = get_settings()
    return {
        "answer_value_max_bytes": ANSWER_VALUE_MAX_BYTES,
        "answer_file_max_bytes": settings.answer_file_max_bytes,
        "identity_check_max_bytes": settings.identity_check_max_bytes,
    }


def test_limits_are_known_before_start_and_during_the_attempt(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    bank_id = create_bank(client, teacher_tokens)
    question = create_question(client, teacher_tokens, bank_id, "ESSAY")
    exam_id = create_exam(client, teacher_tokens, [question["id"]])
    assignment_id = assign(client, teacher_tokens, exam_id, "student-a")
    session_id = open_session(client, student_tokens, assignment_id)
    # До старта вопросов нет, но снимок личности отправляется уже на этом шаге.
    before = detail(client, student_tokens, session_id)
    assert before["exam"]["questions"] == []
    assert before["exam"]["limits"] == expected_limits()
    start(client, student_tokens, session_id)
    assert detail(client, student_tokens, session_id)["exam"]["limits"] == expected_limits()


def test_limits_follow_the_server_configuration(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    exam = running_exam(client, teacher_tokens, student_tokens, ["IMAGE_FILE"])
    monkeypatch.setattr(get_settings(), "answer_file_max_bytes", 3 * 1024 * 1024)
    monkeypatch.setattr(get_settings(), "identity_check_max_bytes", 512 * 1024)
    limits = detail(client, student_tokens, exam["session_id"])["exam"]["limits"]
    assert limits == {
        "answer_value_max_bytes": ANSWER_VALUE_MAX_BYTES,
        "answer_file_max_bytes": 3 * 1024 * 1024,
        "identity_check_max_bytes": 512 * 1024,
    }


def test_answer_value_limit_is_the_one_autosave_enforces(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    exam = running_exam(client, teacher_tokens, student_tokens, ["ESSAY"])
    session_id = exam["session_id"]
    question_id = exam["questions"]["ESSAY"]["id"]
    limit = detail(client, student_tokens, session_id)["exam"]["limits"]["answer_value_max_bytes"]
    # Размер value — длина JSON в UTF-8: строка занимает текст + 2 байта кавычек.
    fits = autosave(
        client, student_tokens, session_id, question_id, "x" * (limit - 2), key="ux2-fit-0001"
    )
    assert fits.status_code == 200, fits.text
    too_big = autosave(
        client,
        student_tokens,
        session_id,
        question_id,
        "x" * (limit - 1),
        key="ux2-big-0001",
        expected_version=1,
    )
    assert too_big.status_code == 422
    stored = client.get(f"/api/v1/sessions/{session_id}", headers=bearer(student_tokens)).json()
    assert [answer["version"] for answer in stored["answers"]] == [1]

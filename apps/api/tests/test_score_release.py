"""Балл — сразу, прокторинг его не задерживает; правильные ответы — после экзамена для всех."""

from datetime import timedelta
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.timeutils import utc_now
from tests.conftest import bearer, login
from tests.helpers import event
from tests.helpers_delivery import load_session, set_assignment, set_exam, set_session
from tests.helpers_exams import make_bank, make_exam, make_question, run_attempt
from tests.helpers_proctoring import ai_event, post_events, review

Factory = async_sessionmaker[AsyncSession]


def submit(client: TestClient, tokens: dict[str, str], session_id: str) -> dict[str, Any]:
    response = client.post(f"/api/v1/sessions/{session_id}/submit", headers=bearer(tokens))
    assert response.status_code == 200, response.text
    return response.json()


def result_of(client: TestClient, tokens: dict[str, str], session_id: str) -> dict[str, Any]:
    rows = client.get("/api/v1/me/results", headers=bearer(tokens)).json()
    return next(row for row in rows if row["session_id"] == session_id)


def own_review(client: TestClient, tokens: dict[str, str], session_id: str):  # noqa: ANN201
    return client.get(f"/api/v1/me/sessions/{session_id}/review", headers=bearer(tokens))


@pytest.fixture
def attempt(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> dict[str, str]:
    """Идущая попытка с верным ответом; настройки экзамена — по умолчанию."""
    question = make_question(
        client, teacher_tokens, make_bank(client, teacher_tokens), "SINGLE_CHOICE"
    )
    options = sorted(question["options"], key=lambda option: option["position"])
    right = options[question["correct_answer_json"]]["id"]
    exam = make_exam(client, teacher_tokens, [question["id"]])
    session_id = run_attempt(
        client,
        teacher_tokens,
        student_tokens,
        exam["id"],
        "student-a",
        {question["id"]: right},
        submit=False,
    )
    return {"session_id": session_id, "exam_id": exam["id"], "question_id": question["id"]}


def incidents(client: TestClient, tokens: dict[str, str], session_id: str) -> list[dict[str, Any]]:
    return client.get(f"/api/v1/sessions/{session_id}/incidents", headers=bearer(tokens)).json()


def test_score_is_shown_at_once_without_violations(
    client: TestClient, student_tokens: dict[str, str], attempt: dict[str, str]
) -> None:
    # Технический сбой нарушением не считается и оценку не задерживает.
    sent = post_events(client, student_tokens, attempt["session_id"], event(1, "NETWORK_LOST"))
    assert sent.status_code in {200, 202}, sent.text
    submitted = submit(client, student_tokens, attempt["session_id"])
    assert submitted["score_earned"] == submitted["score_possible"] > 0
    assert submitted["awaiting_proctor_review"] is False
    result = result_of(client, student_tokens, attempt["session_id"])
    assert (result["visibility_state"], result["score_visible"]) == ("FINAL", True)


@pytest.mark.parametrize("decision", ["CONFIRMED", "REJECTED"])
def test_score_is_shown_at_once_while_the_proctor_still_reviews_episodes(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    attempt: dict[str, str],
    decision: str,
) -> None:
    session_id = attempt["session_id"]
    post_events(client, student_tokens, session_id, ai_event(1, "PHONE_DETECTED"))
    submitted = submit(client, student_tokens, session_id)
    # Балл — в ответе на сдачу; о проверке эпизодов студенту только сообщается.
    assert submitted["score_earned"] == submitted["score_possible"] > 0
    assert submitted["awaiting_proctor_review"] is True

    # Балл виден во всех ответах студенту.
    detail = client.get(f"/api/v1/sessions/{session_id}", headers=bearer(student_tokens)).json()
    assert detail["score_earned"] == submitted["score_earned"]
    assert detail["awaiting_proctor_review"] is True
    [listed] = client.get("/api/v1/me/assignments", headers=bearer(student_tokens)).json()
    assert listed["last_session"]["score_earned"] == submitted["score_earned"]
    assert listed["last_session"]["awaiting_proctor_review"] is True
    result = result_of(client, student_tokens, session_id)
    assert (result["visibility_state"], result["score_visible"]) == ("FINAL", True)
    assert result["score_earned"] == submitted["score_earned"]
    assert result["awaiting_proctor_review"] is True
    opened = own_review(client, student_tokens, session_id)
    assert opened.status_code == 200, opened.text
    assert opened.json()["result"]["awaiting_proctor_review"] is True

    [incident] = incidents(client, teacher_tokens, session_id)
    # «Неоднозначно» — ещё не решение: эпизод остаётся в очереди проктора.
    undecided = review(client, teacher_tokens, incident["id"], "INCONCLUSIVE", "release-0001")
    assert undecided.status_code == 200
    assert result_of(client, student_tokens, session_id)["awaiting_proctor_review"] is True

    decided = review(client, teacher_tokens, incident["id"], decision, "release-0002")
    assert decided.status_code == 200, decided.text
    final = result_of(client, student_tokens, session_id)
    # Решение проктора балл не меняет; сообщение о проверке снимается.
    assert (final["visibility_state"], final["awaiting_proctor_review"]) == ("FINAL", False)
    assert final["score_earned"] == final["score_possible"] > 0


def test_the_notice_stays_until_every_episode_is_decided(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    attempt: dict[str, str],
) -> None:
    session_id = attempt["session_id"]
    post_events(
        client,
        student_tokens,
        session_id,
        ai_event(1, "PHONE_DETECTED"),
        ai_event(2, "MULTIPLE_FACES"),
    )
    submit(client, student_tokens, session_id)
    first, second = incidents(client, teacher_tokens, session_id)
    review(client, teacher_tokens, first["id"], "REJECTED", "release-0001")
    result = result_of(client, student_tokens, session_id)
    assert (result["awaiting_proctor_review"], result["score_visible"]) == (True, True)
    review(client, teacher_tokens, second["id"], "REJECTED", "release-0002")
    assert result_of(client, student_tokens, session_id)["awaiting_proctor_review"] is False


def test_the_exam_setting_still_decides_and_attempts_held_before_are_released(
    client: TestClient,
    student_tokens: dict[str, str],
    attempt: dict[str, str],
    session_factory: Factory,
) -> None:
    session_id = attempt["session_id"]
    post_events(client, student_tokens, session_id, ai_event(1, "PHONE_DETECTED"))
    submit(client, student_tokens, session_id)
    snapshot = dict(load_session(session_factory, session_id).policy_snapshot)
    # Новые попытки правило задержки в снимок не записывают.
    assert "score_after_review" not in snapshot

    # «Не показывать»: балла нет, что бы ни решил проктор.
    set_session(
        session_factory, session_id, policy_snapshot={**snapshot, "results_visibility": "HIDDEN"}
    )
    hidden = result_of(client, student_tokens, session_id)
    assert (hidden["visibility_state"], hidden["score_earned"]) == ("HIDDEN", None)

    # Попытка 23–28.12.2026, чей балл ждал проктора: теперь он виден.
    set_session(
        session_factory, session_id, policy_snapshot={**snapshot, "score_after_review": True}
    )
    released = result_of(client, student_tokens, session_id)
    assert (released["visibility_state"], released["score_visible"]) == ("FINAL", True)
    assert released["score_earned"] == released["score_possible"] > 0


def test_answers_open_only_when_the_exam_is_over_for_everyone(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: Factory,
) -> None:
    bank_id = make_bank(client, teacher_tokens)
    kinds = ("SINGLE_CHOICE", "TRUE_FALSE", "ORDERING", "MATCHING")
    questions = {kind: make_question(client, teacher_tokens, bank_id, kind) for kind in kinds}
    exam = make_exam(client, teacher_tokens, [item["id"] for item in questions.values()])
    ordering = questions["ORDERING"]
    by_position = {option["position"]: option["id"] for option in ordering["options"]}
    right_order = [by_position[position] for position in ordering["correct_answer_json"]]
    session_id = run_attempt(
        client,
        teacher_tokens,
        student_tokens,
        exam["id"],
        "student-a",
        {questions["TRUE_FALSE"]["id"]: False, ordering["id"]: right_order},
    )
    classmate = login(client, "student-a2@example.edu")
    writing = run_attempt(
        client, teacher_tokens, classmate, exam["id"], "student-a2", {}, submit=False
    )

    body = own_review(client, student_tokens, session_id).json()
    # Общий балл виден сразу, разбор — без единой подсказки для тех, кто ещё пишет.
    assert body["result"]["score_earned"] is not None
    assert body["answers_visible"] is False and body["answers_visible_after"].endswith("Z")
    items = {item["question_type"]: item for item in body["items"]}
    for item in items.values():
        hidden = (item["correct_answer"], item["is_correct"], item["awarded_points"])
        assert hidden == (None, None, None)
    assert items["TRUE_FALSE"]["value"] is False
    assert items["ORDERING"]["value"] == right_order
    assert len(items["MATCHING"]["content_json"]["targets"]) > 0
    for kind in ("ORDERING", "MATCHING"):
        shown = [option["id"] for option in items[kind]["options"]]
        delivered = client.get(f"/api/v1/sessions/{writing}", headers=bearer(classmate)).json()
        assert sorted(shown) == sorted(
            option["id"]
            for question in delivered["exam"]["questions"]
            if question["question_type"] == kind
            for option in question["options"]
        )
        assert [option["position"] for option in items[kind]["options"]] == list(range(len(shown)))

    # Окно закрылось, но однокурсник дописывает (дополнительное время).
    set_exam(session_factory, exam["id"], ends_at=utc_now() - timedelta(minutes=1))
    body = own_review(client, student_tokens, session_id).json()
    assert (body["answers_visible"], body["answers_visible_after"]) == (False, None)
    submit(client, classmate, writing)

    # Кому-то выдан повторный доступ после окна.
    [assignment] = [
        item["id"]
        for item in client.get("/api/v1/me/assignments", headers=bearer(classmate)).json()
        if item["exam"]["id"] == exam["id"]
    ]
    set_assignment(session_factory, assignment, access_until=utc_now() + timedelta(days=1))
    assert own_review(client, student_tokens, session_id).json()["answers_visible"] is False
    set_assignment(session_factory, assignment, access_until=None)

    body = own_review(client, student_tokens, session_id).json()
    assert body["answers_visible"] is True
    items = {item["question_type"]: item for item in body["items"]}
    assert items["TRUE_FALSE"]["correct_answer"] == questions["TRUE_FALSE"]["correct_answer_json"]
    assert items["ORDERING"]["is_correct"] is True
    # Проверяющему и отчётам скрытие не мешало.
    grading = client.get(
        f"/api/v1/sessions/{session_id}/grading", headers=bearer(teacher_tokens)
    ).json()
    assert all(item["correct_answer"] is not None for item in grading["items"])

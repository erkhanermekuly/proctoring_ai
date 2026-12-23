"""Результаты студента по правилам видимости, статистика экзамена, отчёты и CSV."""

import csv
import io

from fastapi.testclient import TestClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.timeutils import utc_now
from tests.conftest import bearer, login
from tests.helpers_delivery import set_exam
from tests.helpers_exams import (
    correct_value,
    make_bank,
    make_exam,
    make_question,
    run_attempt,
    wrong_value,
)


def test_my_results_follow_visibility_rules(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    bank_id = make_bank(client, teacher_tokens)
    choice = make_question(client, teacher_tokens, bank_id, "TRUE_FALSE")
    essay = make_question(client, teacher_tokens, bank_id, "ESSAY")
    answers = {choice["id"]: True, essay["id"]: "text"}
    sessions = {}
    for visibility in ("AFTER_GRADING", "IMMEDIATE", "HIDDEN"):
        exam = make_exam(
            client,
            teacher_tokens,
            [choice["id"], essay["id"]],
            title=f"Exam {visibility}",
            results_visibility=visibility,
        )
        sessions[visibility] = run_attempt(
            client, teacher_tokens, student_tokens, exam["id"], "student-a", answers
        )
    results = {
        item["session_id"]: item
        for item in client.get("/api/v1/me/results", headers=bearer(student_tokens)).json()
    }
    after = results[sessions["AFTER_GRADING"]]
    assert after["visibility_state"] == "AWAITING_GRADING" and after["score_earned"] is None
    immediate = results[sessions["IMMEDIATE"]]
    assert immediate["visibility_state"] == "PRELIMINARY"
    assert (immediate["score_earned"], immediate["score_possible"]) == (2, 4)
    hidden = results[sessions["HIDDEN"]]
    assert hidden["visibility_state"] == "HIDDEN" and hidden["score_possible"] is None

    for session_id in sessions.values():
        client.patch(
            f"/api/v1/sessions/{session_id}/answers/{essay['id']}/grade",
            headers=bearer(teacher_tokens),
            json={"awarded_points": 1},
        )
    graded = {
        item["session_id"]: item
        for item in client.get("/api/v1/me/results", headers=bearer(student_tokens)).json()
    }
    assert graded[sessions["AFTER_GRADING"]]["visibility_state"] == "FINAL"
    assert graded[sessions["AFTER_GRADING"]]["score_earned"] == 3
    assert graded[sessions["HIDDEN"]]["score_earned"] is None
    assert client.get("/api/v1/me/results", headers=bearer(teacher_tokens)).status_code == 403


def test_student_review_follows_visibility_rules(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """Разбор своих ответов: верно/неверно, баллы и правильный ответ — по правилам видимости."""
    bank_id = make_bank(client, teacher_tokens)
    choice = make_question(client, teacher_tokens, bank_id, "TRUE_FALSE")
    essay = make_question(client, teacher_tokens, bank_id, "ESSAY")
    answers = {choice["id"]: True, essay["id"]: "text"}
    sessions = {}
    for visibility in ("AFTER_GRADING", "IMMEDIATE", "HIDDEN"):
        exam = make_exam(
            client,
            teacher_tokens,
            [choice["id"], essay["id"]],
            title=f"Review {visibility}",
            results_visibility=visibility,
        )
        sessions[visibility] = run_attempt(
            client, teacher_tokens, student_tokens, exam["id"], "student-a", answers
        )
        # Экзамен закончился: до этого правильные ответы скрыты (test_score_release).
        set_exam(session_factory, exam["id"], ends_at=utc_now())
    student = bearer(student_tokens)

    review = client.get(f"/api/v1/me/sessions/{sessions['IMMEDIATE']}/review", headers=student)
    assert review.status_code == 200, review.text
    body = review.json()
    assert body["result"]["visibility_state"] == "PRELIMINARY"
    items = {item["question_id"]: item for item in body["items"]}
    assert items[choice["id"]]["is_correct"] is True
    assert items[choice["id"]]["correct_answer"] == choice["correct_answer_json"]
    assert items[choice["id"]]["awarded_points"] == items[choice["id"]]["max_points"]
    assert items[essay["id"]]["requires_manual_grading"] is True
    assert items[essay["id"]]["awarded_points"] is None
    assert "grader_comment" not in items[essay["id"]] and "graded_by" not in items[essay["id"]]

    hidden = client.get(f"/api/v1/me/sessions/{sessions['HIDDEN']}/review", headers=student)
    assert hidden.status_code == 409 and hidden.json()["detail"]["code"] == "RESULTS_NOT_AVAILABLE"
    assert hidden.json()["detail"]["visibility_state"] == "HIDDEN"
    waiting = client.get(f"/api/v1/me/sessions/{sessions['AFTER_GRADING']}/review", headers=student)
    assert waiting.status_code == 409
    assert waiting.json()["detail"]["visibility_state"] == "AWAITING_GRADING"
    client.patch(
        f"/api/v1/sessions/{sessions['AFTER_GRADING']}/answers/{essay['id']}/grade",
        headers=bearer(teacher_tokens),
        json={"awarded_points": 1},
    )
    final = client.get(f"/api/v1/me/sessions/{sessions['AFTER_GRADING']}/review", headers=student)
    assert final.status_code == 200 and final.json()["result"]["visibility_state"] == "FINAL"
    assert {item["question_id"]: item["awarded_points"] for item in final.json()["items"]} == {
        choice["id"]: items[choice["id"]]["max_points"],
        essay["id"]: 1,
    }

    # Чужие и сотрудники: преподаватель — 403 (нет sessions.self), другой студент — 404.
    assert (
        client.get(
            f"/api/v1/me/sessions/{sessions['IMMEDIATE']}/review", headers=bearer(teacher_tokens)
        ).status_code
        == 403
    )
    other = bearer(login(client, "student-a2@example.edu"))
    assert (
        client.get(f"/api/v1/me/sessions/{sessions['IMMEDIATE']}/review", headers=other).status_code
        == 404
    )


def test_exam_statistics_reports_and_csv(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    other_teacher_tokens: dict[str, str],
) -> None:
    headers = bearer(teacher_tokens)
    bank_id = make_bank(client, teacher_tokens)
    choice = make_question(client, teacher_tokens, bank_id, "SINGLE_CHOICE")
    numeric = make_question(client, teacher_tokens, bank_id, "NUMERIC")
    exam = make_exam(client, teacher_tokens, [choice["id"], numeric["id"]], title="=Stats exam")
    run_attempt(
        client,
        teacher_tokens,
        student_tokens,
        exam["id"],
        "student-a",
        {choice["id"]: correct_value(choice), numeric["id"]: correct_value(numeric)},
    )
    other = login(client, "student-a2@example.edu")
    run_attempt(
        client,
        teacher_tokens,
        other,
        exam["id"],
        "student-a2",
        {choice["id"]: wrong_value(choice)},
    )
    stats = client.get(f"/api/v1/reports/exams/{exam['id']}/stats", headers=headers)
    assert stats.status_code == 200, stats.text
    body = stats.json()
    assert body["totals"]["assigned"] == 2 and body["totals"]["finished"] == 2
    assert body["totals"]["average_score_fraction"] == 0.5
    assert body["totals"]["min_score_fraction"] == 0 and body["totals"]["max_score_fraction"] == 1
    rows = {row["question_id"]: row for row in body["questions"]}
    assert rows[choice["id"]]["presented"] == 2 and rows[choice["id"]]["answered"] == 2
    assert rows[choice["id"]]["correct_rate"] == 0.5
    assert rows[numeric["id"]]["answered"] == 1 and rows[numeric["id"]]["correct_rate"] == 1

    reports = client.get(f"/api/v1/reports/exams/{exam['id']}/sessions", headers=headers)
    assert reports.status_code == 200
    names = {item["student_name"] for item in reports.json()}
    assert names == {"Student A", "Student A2"}
    session_id = reports.json()[0]["session_id"]
    single = client.get(f"/api/v1/reports/sessions/{session_id}", headers=headers).json()
    assert single["exam_title"] == "=Stats exam" and single["risk_score"] is None

    exported = client.get(f"/api/v1/reports/exams/{exam['id']}/export.csv", headers=headers)
    assert exported.status_code == 200
    table = list(csv.reader(io.StringIO(exported.text.lstrip("﻿"))))
    assert table[0][:3] == ["session_id", "student_id", "status"]
    assert table[0][8:11] == ["student_name", "student_email", "exam_title"]
    emails = {row[9] for row in table[1:]}
    assert emails == {"student-a@example.edu", "student-a2@example.edu"}
    assert {row[10] for row in table[1:]} == {"'=Stats exam"}

    client.post(
        f"/api/v1/exams/{exam['id']}/staff",
        headers=headers,
        json={"user_ids": ["teacher-a2"], "role": "PROCTOR"},
    )
    colleague = bearer(other_teacher_tokens)
    assert (
        client.get(f"/api/v1/reports/exams/{exam['id']}/stats", headers=colleague).status_code
        == 403
    )
    assert (
        client.get(f"/api/v1/reports/exams/{exam['id']}/export.csv", headers=colleague).status_code
        == 403
    )

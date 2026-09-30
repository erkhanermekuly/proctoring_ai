"""Автооценивание в канонических форматах, очередь и экран проверки, ручная оценка и
исправление автоматической оценки с аудитом."""

import hashlib

from fastapi.testclient import TestClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.models import MediaFile, MediaKind
from tests.conftest import FakeStorage, bearer, login
from tests.helpers_exams import (
    AUTO_TYPES,
    PNG_BYTES,
    correct_value,
    make_bank,
    make_exam,
    make_question,
    run_attempt,
    run_db,
    save,
)


def test_answers_in_canonical_format_are_graded(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    """Регресс BUG-01: верные ответы из UI (id вариантов) получают полный балл."""
    from tests.helpers_exams import wrong_value

    bank_id = make_bank(client, teacher_tokens)
    questions = [make_question(client, teacher_tokens, bank_id, kind) for kind in AUTO_TYPES]
    exam = make_exam(client, teacher_tokens, [question["id"] for question in questions])
    right = run_attempt(
        client,
        teacher_tokens,
        student_tokens,
        exam["id"],
        "student-a",
        {question["id"]: correct_value(question) for question in questions},
    )
    other = login(client, "student-a2@example.edu")
    wrong = run_attempt(
        client,
        teacher_tokens,
        other,
        exam["id"],
        "student-a2",
        {question["id"]: wrong_value(question) for question in questions},
    )
    view = client.get(f"/api/v1/sessions/{right}/grading", headers=bearer(teacher_tokens))
    assert view.status_code == 200, view.text
    body = view.json()
    assert body["session"]["score_earned"] == body["session"]["score_possible"] == 14
    assert body["session"]["grading_status"] == "GRADED"
    assert all(item["is_correct"] for item in body["items"]), [
        (item["question_type"], item["value"]) for item in body["items"] if not item["is_correct"]
    ]
    failed = client.get(f"/api/v1/sessions/{wrong}/grading", headers=bearer(teacher_tokens))
    assert failed.json()["session"]["score_earned"] == 0
    assert not any(item["is_correct"] for item in failed.json()["items"])


def test_manual_grading_queue_comments_and_override(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    other_teacher_tokens: dict[str, str],
    admin_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
    storage: FakeStorage,
) -> None:
    headers = bearer(teacher_tokens)
    bank_id = make_bank(client, teacher_tokens)
    choice = make_question(client, teacher_tokens, bank_id, "SINGLE_CHOICE")
    essay = make_question(client, teacher_tokens, bank_id, "ESSAY")
    drawing = make_question(client, teacher_tokens, bank_id, "IMAGE_FILE")
    blank = make_question(client, teacher_tokens, bank_id, "SHORT_TEXT")
    exam = make_exam(
        client, teacher_tokens, [choice["id"], essay["id"], drawing["id"], blank["id"]]
    )
    session_id = run_attempt(
        client,
        teacher_tokens,
        student_tokens,
        exam["id"],
        "student-a",
        {
            choice["id"]: choice["options"][0]["id"],
            essay["id"]: "Честность важна",
            blank["id"]: " ",
        },
        submit=False,
    )
    not_finished = client.get(f"/api/v1/sessions/{session_id}/grading", headers=headers)
    assert not_finished.status_code == 409
    assert not_finished.json()["detail"]["code"] == "SESSION_NOT_FINISHED"

    storage.objects["tenant/org-a/answers/drawing.png"] = PNG_BYTES
    sha = hashlib.sha256(PNG_BYTES).hexdigest()
    run_db(
        session_factory,
        MediaFile(
            id="answer-file-1",
            organization_id="org-a",
            kind=MediaKind.ANSWER_FILE,
            object_key="tenant/org-a/answers/drawing.png",
            media_type="image/png",
            filename="drawing.png",
            size_bytes=len(PNG_BYTES),
            sha256=sha,
            uploaded_by="student-a",
            question_id=drawing["id"],
            session_id=session_id,
        ),
    )
    file_value = {
        "file_id": "answer-file-1",
        "name": "drawing.png",
        "size": len(PNG_BYTES),
        "type": "image/png",
        "sha256": sha,
    }
    save(client, student_tokens, session_id, drawing["id"], file_value, "file-answer-01")
    submitted = client.post(f"/api/v1/sessions/{session_id}/submit", headers=bearer(student_tokens))
    assert submitted.json()["grading_status"] == "PENDING_MANUAL"

    queue = client.get(f"/api/v1/grading/queue?exam_id={exam['id']}", headers=headers)
    assert queue.status_code == 200, queue.text
    [item] = queue.json()
    assert item["session_id"] == session_id and item["pending_count"] == 2
    assert item["student_name"] == "Student A"
    view = client.get(f"/api/v1/sessions/{session_id}/grading", headers=headers).json()
    items = {entry["question_id"]: entry for entry in view["items"]}
    assert items[choice["id"]]["correct_answer"] == 1 and items[choice["id"]]["is_correct"] is False
    assert items[blank["id"]]["requires_manual_grading"] is False
    assert items[blank["id"]]["awarded_points"] == 0
    assert items[essay["id"]]["value"] == "Честность важна"
    answer_file = items[drawing["id"]]["file"]
    assert answer_file["filename"] == "drawing.png"
    assert client.get(answer_file["url"]).content == PNG_BYTES

    too_many = client.patch(
        f"/api/v1/sessions/{session_id}/answers/{essay['id']}/grade",
        headers=headers,
        json={"awarded_points": 3},
    )
    assert too_many.status_code == 422
    assert too_many.json()["detail"]["code"] == "POINTS_EXCEED_MAX"
    graded = client.patch(
        f"/api/v1/sessions/{session_id}/answers/{essay['id']}/grade",
        headers=headers,
        json={"awarded_points": 1.5, "comment": "Нужны примеры"},
    )
    assert graded.status_code == 200, graded.text
    assert graded.json()["grading_status"] == "PENDING_MANUAL"
    assert graded.json()["comment"] == "Нужны примеры"
    file_graded = client.patch(
        f"/api/v1/sessions/{session_id}/answers/{drawing['id']}/grade",
        headers=headers,
        json={"awarded_points": 2},
    )
    assert file_graded.json()["grading_status"] == "GRADED"
    assert file_graded.json()["score_earned"] == 3.5
    assert client.get("/api/v1/grading/queue", headers=headers).json() == []

    override = client.patch(
        f"/api/v1/sessions/{session_id}/answers/{choice['id']}/grade",
        headers=headers,
        json={"awarded_points": 2, "comment": "Опечатка в варианте"},
    )
    assert override.status_code == 200, override.text
    assert override.json()["score_earned"] == 5.5 and override.json()["is_correct"] is True
    again = client.get(f"/api/v1/sessions/{session_id}/grading", headers=headers).json()
    choice_item = next(entry for entry in again["items"] if entry["question_id"] == choice["id"])
    assert choice_item["overridden"] is True
    assert choice_item["grader_comment"] == "Опечатка в варианте"
    audit = client.get("/api/v1/admin/audit-logs?limit=100", headers=bearer(admin_tokens)).json()
    [entry] = [row for row in audit if row["action"] == "answer.grade_overridden"]
    assert entry["old_values"]["awarded_points"] == 0
    assert entry["new_values"]["awarded_points"] == 2

    unanswered = client.patch(
        f"/api/v1/sessions/{session_id}/answers/unknown-question/grade",
        headers=headers,
        json={"awarded_points": 1},
    )
    assert unanswered.status_code == 404
    client.post(
        f"/api/v1/exams/{exam['id']}/staff",
        headers=headers,
        json={"user_ids": ["teacher-a2"], "role": "PROCTOR"},
    )
    colleague = bearer(other_teacher_tokens)
    forbidden = client.get(f"/api/v1/sessions/{session_id}/grading", headers=colleague)
    assert forbidden.status_code == 403
    assert client.get("/api/v1/grading/queue?include_graded=true", headers=colleague).json() == []

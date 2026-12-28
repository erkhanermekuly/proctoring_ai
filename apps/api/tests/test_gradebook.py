"""Журнал преподавателя: группа × экзамены, лучшая попытка, экспорт CSV, область видимости."""

import csv
import io

from fastapi.testclient import TestClient

from tests.conftest import bearer, login
from tests.helpers import start_session
from tests.helpers_exams import (
    correct_value,
    make_bank,
    make_exam,
    make_question,
    save,
    wrong_value,
)


def make_group(client: TestClient, tokens: dict[str, str], name: str, members: list[str]) -> str:
    created = client.post("/api/v1/admin/groups", headers=bearer(tokens), json={"name": name})
    assert created.status_code == 201, created.text
    group_id = created.json()["id"]
    added = client.post(
        f"/api/v1/admin/groups/{group_id}/members",
        headers=bearer(tokens),
        json={"user_ids": members},
    )
    assert added.status_code == 200, added.text
    return group_id


def finish_attempt(
    client: TestClient, student_tokens: dict[str, str], assignment_id: str, question: dict, value
) -> str:
    session_id = start_session(client, student_tokens, assignment_id)["session_id"]
    save(client, student_tokens, session_id, question["id"], value, f"gradebook-{session_id}")
    submitted = client.post(f"/api/v1/sessions/{session_id}/submit", headers=bearer(student_tokens))
    assert submitted.status_code == 200, submitted.text
    return session_id


def test_gradebook_matrix_export_and_scope(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    other_teacher_tokens: dict[str, str],
    proctor_tokens: dict[str, str],
    admin_tokens: dict[str, str],
) -> None:
    headers = bearer(teacher_tokens)
    group_id = make_group(client, teacher_tokens, "ИС-22", ["student-a", "student-a2"])
    bank_id = make_bank(client, teacher_tokens)
    choice = make_question(client, teacher_tokens, bank_id, "SINGLE_CHOICE")
    exam = make_exam(client, teacher_tokens, [choice["id"]], title="=Базы данных", max_attempts=2)
    # Черновик в журнал не попадает: студенты его не сдают.
    make_exam(client, teacher_tokens, [choice["id"]], title="Черновик", publish=False)
    assigned = client.post(
        f"/api/v1/exams/{exam['id']}/assignments", headers=headers, json={"group_ids": [group_id]}
    )
    assert assigned.status_code == 201, assigned.text
    assignments = {item["student_id"]: item["id"] for item in assigned.json()}

    # student-a: неверная попытка, затем верная — в журнале лучшая (1 из 2 баллов → 2 из 2).
    finish_attempt(client, student_tokens, assignments["student-a"], choice, wrong_value(choice))
    best = finish_attempt(
        client, student_tokens, assignments["student-a"], choice, correct_value(choice)
    )
    # student-a2 только начал попытку.
    other_student = login(client, "student-a2@example.edu")
    start_session(client, other_student, assignments["student-a2"])

    groups = client.get("/api/v1/gradebook/groups", headers=headers)
    assert groups.status_code == 200, groups.text
    listed = {item["id"]: item for item in groups.json()["items"]}
    assert listed[group_id]["member_count"] == 2 and listed[group_id]["exam_count"] == 1

    response = client.get(f"/api/v1/gradebook/groups/{group_id}", headers=headers)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["group"]["name"] == "ИС-22"
    assert [item["title"] for item in body["exams"]] == ["=Базы данных"]
    column = body["exams"][0]
    assert (column["assigned"], column["finished"], column["average_fraction"]) == (2, 1, 1.0)
    students = {item["id"]: item for item in body["students"]}
    assert list(students) == ["student-a", "student-a2"]
    cell_a = students["student-a"]["cells"][0]
    assert cell_a["state"] == "COMPLETED" and cell_a["attempts"] == 2
    assert cell_a["session_id"] == best and cell_a["attempt_number"] == 2
    assert (cell_a["score_earned"], cell_a["score_possible"], cell_a["fraction"]) == (2, 2, 1.0)
    assert cell_a["grading_status"] == "GRADED" and cell_a["risk_score"] is None
    assert students["student-a"]["average_fraction"] == 1.0
    cell_a2 = students["student-a2"]["cells"][0]
    assert cell_a2["state"] == "IN_PROGRESS" and cell_a2["attempts"] == 1
    assert cell_a2["score_earned"] is None and students["student-a2"]["average_fraction"] is None

    exported = client.get(f"/api/v1/gradebook/groups/{group_id}/export.csv", headers=headers)
    assert exported.status_code == 200, exported.text
    assert exported.headers["content-type"].startswith("text/csv")
    table = list(csv.reader(io.StringIO(exported.text.lstrip("﻿"))))
    assert table[0][:2] == ["student_name", "student_email"]
    # Название экзамена, похожее на формулу, экранируется.
    assert table[0][2].startswith("'=Базы данных (") and table[0][3].endswith(" %")
    assert table[0][-1] == "average_percent"
    rows = {row[1]: row for row in table[1:]}
    assert rows["student-a@example.edu"][2:] == ["2", "100", "100"]
    assert rows["student-a2@example.edu"][2:] == ["", "", ""]

    # Область видимости: чужой преподаватель группу не видит, проктору журнал недоступен,
    # администратор (надзор) видит всё.
    colleague = bearer(other_teacher_tokens)
    assert group_id not in {
        item["id"]
        for item in client.get("/api/v1/gradebook/groups", headers=colleague).json()["items"]
    }
    hidden = client.get(f"/api/v1/gradebook/groups/{group_id}", headers=colleague)
    assert hidden.status_code == 404 and hidden.json()["detail"]["code"] == "GROUP_NOT_FOUND"
    # Без reports.read (студент) — 403; надзор (проктор, администратор) видит все группы.
    assert (
        client.get(
            f"/api/v1/gradebook/groups/{group_id}", headers=bearer(student_tokens)
        ).status_code
        == 403
    )
    for tokens in (proctor_tokens, admin_tokens):
        oversight = client.get(f"/api/v1/gradebook/groups/{group_id}", headers=bearer(tokens))
        assert oversight.status_code == 200 and len(oversight.json()["exams"]) == 1


def test_gradebook_cells_without_assignment_and_audit(
    client: TestClient, teacher_tokens: dict[str, str], admin_tokens: dict[str, str]
) -> None:
    headers = bearer(teacher_tokens)
    group_id = make_group(client, teacher_tokens, "ИС-23", ["student-a", "student-a2"])
    bank_id = make_bank(client, teacher_tokens)
    question = make_question(client, teacher_tokens, bank_id, "TRUE_FALSE")
    exam = make_exam(client, teacher_tokens, [question["id"]], title="Поимённое назначение")
    # Назначен только один студент группы: экзамен всё равно становится столбцом.
    assigned = client.post(
        f"/api/v1/exams/{exam['id']}/assignments",
        headers=headers,
        json={"student_ids": ["student-a"]},
    )
    assert assigned.status_code == 201, assigned.text

    body = client.get(f"/api/v1/gradebook/groups/{group_id}", headers=headers).json()
    assert body["exams"][0]["assigned"] == 1 and body["exams"][0]["finished"] == 0
    states = {item["id"]: item["cells"][0]["state"] for item in body["students"]}
    assert states == {"student-a": "NOT_STARTED", "student-a2": "NOT_ASSIGNED"}

    audit = client.get(
        "/api/v1/admin/audit-logs",
        headers=bearer(admin_tokens),
        params={"action": "report.gradebook_viewed", "limit": 5},
    )
    assert audit.status_code == 200, audit.text
    entries = audit.json()["items"] if isinstance(audit.json(), dict) else audit.json()
    assert any(item["object_id"] == group_id for item in entries)


def test_students_assigned_by_name_without_a_group_have_their_own_section(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    other_teacher_tokens: dict[str, str],
    admin_tokens: dict[str, str],
) -> None:
    headers = bearer(teacher_tokens)
    bank_id = make_bank(client, teacher_tokens)
    question = make_question(client, teacher_tokens, bank_id, "TRUE_FALSE")
    exam = make_exam(client, teacher_tokens, [question["id"]], title="Пробный экзамен")
    # Экзамен опубликован, но никому не назначен: раздела «Без группы» ещё нет.
    before = client.get("/api/v1/gradebook/groups", headers=headers).json()["items"]
    assert "ungrouped" not in {item["id"] for item in before}

    assigned = client.post(
        f"/api/v1/exams/{exam['id']}/assignments",
        headers=headers,
        json={"student_ids": ["student-a", "student-a2"]},
    )
    assert assigned.status_code == 201, assigned.text
    assignments = {item["student_id"]: item["id"] for item in assigned.json()}
    session_id = finish_attempt(
        client, student_tokens, assignments["student-a"], question, correct_value(question)
    )

    # Студенты ни в одной группе: без раздела их результата в журнале не было бы совсем.
    items = client.get("/api/v1/gradebook/groups", headers=headers).json()["items"]
    loose = items[-1]
    assert (loose["id"], loose["kind"], loose["code"]) == ("ungrouped", "UNGROUPED", None)
    assert (loose["member_count"], loose["exam_count"]) == (2, 1)
    assert all(item["kind"] == "GROUP" for item in items[:-1])

    response = client.get("/api/v1/gradebook/groups/ungrouped", headers=headers)
    assert response.status_code == 200, response.text
    body = response.json()
    assert (body["group"]["id"], body["group"]["kind"]) == ("ungrouped", "UNGROUPED")
    assert [item["title"] for item in body["exams"]] == ["Пробный экзамен"]
    assert (body["exams"][0]["assigned"], body["exams"][0]["finished"]) == (2, 1)
    cells = {item["id"]: item["cells"][0] for item in body["students"]}
    assert list(cells) == ["student-a", "student-a2"]
    assert (cells["student-a"]["state"], cells["student-a"]["fraction"]) == ("COMPLETED", 1.0)
    assert cells["student-a"]["session_id"] == session_id
    assert cells["student-a2"]["state"] == "NOT_STARTED"

    exported = client.get("/api/v1/gradebook/groups/ungrouped/export.csv", headers=headers)
    assert exported.status_code == 200, exported.text
    assert 'filename="gradebook-ungrouped.csv"' in exported.headers["content-disposition"]
    table = list(csv.reader(io.StringIO(exported.text.lstrip("﻿"))))
    assert [row[1] for row in table[1:]] == ["student-a@example.edu", "student-a2@example.edu"]
    assert table[1][-1] == "100"

    # Студент, добавленный в группу, уходит из раздела в журнал своей группы.
    group_id = make_group(client, teacher_tokens, "ИС-24", ["student-a2"])
    listed = {
        item["id"]: item
        for item in client.get("/api/v1/gradebook/groups", headers=headers).json()["items"]
    }
    assert list(listed)[-1] == "ungrouped"
    assert listed["ungrouped"]["member_count"] == 1
    assert (listed[group_id]["member_count"], listed[group_id]["exam_count"]) == (1, 1)
    body = client.get("/api/v1/gradebook/groups/ungrouped", headers=headers).json()
    assert [item["id"] for item in body["students"]] == ["student-a"]

    # Чужому преподавателю раздел не показывает ни студентов, ни экзаменов.
    colleague = bearer(other_teacher_tokens)
    foreign = client.get("/api/v1/gradebook/groups", headers=colleague).json()["items"]
    assert "ungrouped" not in {item["id"] for item in foreign}
    empty = client.get("/api/v1/gradebook/groups/ungrouped", headers=colleague)
    assert empty.status_code == 200, empty.text
    assert (empty.json()["students"], empty.json()["exams"]) == ([], [])
    # Без reports.read (студент) — 403; надзор видит студента без группы.
    denied = client.get("/api/v1/gradebook/groups/ungrouped", headers=bearer(student_tokens))
    assert denied.status_code == 403
    oversight = client.get("/api/v1/gradebook/groups/ungrouped", headers=bearer(admin_tokens))
    assert oversight.status_code == 200, oversight.text
    assert "student-a" in {item["id"] for item in oversight.json()["students"]}
    assert "student-a2" not in {item["id"] for item in oversight.json()["students"]}

    audit = client.get(
        "/api/v1/admin/audit-logs",
        headers=bearer(admin_tokens),
        params={"action": "report.gradebook_exported", "limit": 5},
    )
    assert audit.status_code == 200, audit.text
    entries = audit.json()["items"] if isinstance(audit.json(), dict) else audit.json()
    assert any(item["object_id"] == "ungrouped" for item in entries)

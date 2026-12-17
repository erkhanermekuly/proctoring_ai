"""``can_manage`` в GET /exams и GET /exams/{id}: право exams.manage И область управления.

Комиссия (exams.oversee без exams.manage) видит все экзамены, но только для просмотра: сервер
отвечает ей 403 на изменения, поэтому кнопки управления не должны появляться. Отчёты по-прежнему
открыты надзору (authz.can_manage_exam не изменился).
"""

from fastapi.testclient import TestClient

from tests.conftest import bearer, login
from tests.helpers_proctoring import add_staff, running_session


def can_manage(client: TestClient, tokens: dict[str, str], exam_id: str) -> tuple[bool, bool]:
    listed = client.get("/api/v1/exams", headers=bearer(tokens))
    assert listed.status_code == 200, listed.text
    [summary] = [item for item in listed.json() if item["id"] == exam_id]
    detail = client.get(f"/api/v1/exams/{exam_id}", headers=bearer(tokens))
    assert detail.status_code == 200, detail.text
    return summary["can_manage"], detail.json()["can_manage"]


def test_can_manage_requires_the_manage_permission(
    client: TestClient,
    admin_tokens: dict[str, str],
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    proctor_tokens: dict[str, str],
) -> None:
    info = running_session(client, teacher_tokens, student_tokens)
    exam_id, session_id = info["exam_id"], info["session_id"]
    add_staff(client, teacher_tokens, exam_id, "proctor-a", "PROCTOR")
    committee = login(client, "committee-a@example.edu")

    assert can_manage(client, teacher_tokens, exam_id) == (True, True)
    assert can_manage(client, admin_tokens, exam_id) == (True, True)
    assert can_manage(client, proctor_tokens, exam_id) == (False, False)
    assert can_manage(client, committee, exam_id) == (False, False)

    # Сервер действительно не даёт комиссии управлять: флаг совпадает с ответом на действие.
    archive = client.post(f"/api/v1/exams/{exam_id}/archive", headers=bearer(committee))
    assert archive.status_code == 403
    reopen = client.post(
        f"/api/v1/sessions/{session_id}/reopen",
        headers=bearer(committee),
        json={"reason": "Технический сбой подтверждён", "minutes": 15},
    )
    assert reopen.status_code == 403
    # Отчёты и назначения (только чтение) надзору доступны.
    stats = client.get(f"/api/v1/reports/exams/{exam_id}/stats", headers=bearer(committee))
    assert stats.status_code == 200, stats.text
    assignments = client.get(f"/api/v1/exams/{exam_id}/assignments", headers=bearer(committee))
    assert assignments.status_code == 200, assignments.text

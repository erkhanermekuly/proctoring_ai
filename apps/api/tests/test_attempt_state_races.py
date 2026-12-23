"""Попытка завершена, пока шла загрузка файла: запоздавший запрос не возвращает её к жизни."""

from collections.abc import Callable
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.maintenance import close_stale_sessions
from app.models import Exam
from app.timeutils import utc_now
from tests.conftest import FakeStorage, bearer
from tests.helpers import assign, create_published_exam
from tests.helpers_delivery import load_session, run_db, running_exam, set_session
from tests.helpers_proctoring import JPEG, add_staff, run, running_session
from tests.test_delivery_files import PNG, upload

Factory = async_sessionmaker[AsyncSession]


def during_upload(storage: FakeStorage, action: Callable[[], Any]) -> None:
    """``action`` выполняется один раз, когда файл уже принят, а строка попытки ещё не взята."""
    original, fired = storage.put, []

    def put(*args: Any) -> None:
        original(*args)
        if not fired:
            fired.append(True)
            action()

    storage.put = put  # type: ignore[method-assign]


def capture(client: TestClient, tokens: dict[str, str], session_id: str):  # noqa: ANN201
    return client.put(
        f"/api/v1/sessions/{session_id}/identity-check",
        headers={**bearer(tokens), "Content-Type": "image/jpeg"},
        content=JPEG,
    )


def terminate(client: TestClient, tokens: dict[str, str], session_id: str) -> None:
    response = client.post(
        f"/api/v1/sessions/{session_id}/terminate",
        headers=bearer(tokens),
        json={"reason": "Попытка прекращена проктором"},
    )
    assert response.status_code == 200, response.text


def test_late_identity_photo_does_not_revive_a_terminated_attempt(
    client: TestClient,
    teacher_tokens: dict[str, str],
    proctor_tokens: dict[str, str],
    student_tokens: dict[str, str],
    storage: FakeStorage,
    session_factory: Factory,
) -> None:
    info = running_session(client, teacher_tokens, student_tokens, requires_identity_check=True)
    session_id = info["session_id"]
    add_staff(client, teacher_tokens, info["exam_id"], "proctor-a", "PROCTOR")
    during_upload(storage, lambda: terminate(client, proctor_tokens, session_id))
    late = capture(client, student_tokens, session_id)
    assert late.status_code == 409, late.text
    assert load_session(session_factory, session_id).status == "TERMINATED"
    started = client.post(f"/api/v1/sessions/{session_id}/start", headers=bearer(student_tokens))
    assert started.status_code == 409
    # Ненужный снимок не остаётся в хранилище.
    assert storage.objects == {}


def test_second_identity_photo_does_not_restart_a_finished_attempt(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    storage: FakeStorage,
    session_factory: Factory,
) -> None:
    session_id = running_session(
        client, teacher_tokens, student_tokens, requires_identity_check=True
    )["session_id"]
    headers = bearer(student_tokens)

    def finish_the_attempt() -> None:
        assert capture(client, student_tokens, session_id).json()["status"] == "READY"
        for step in ("start", "submit"):
            response = client.post(f"/api/v1/sessions/{session_id}/{step}", headers=headers)
            assert response.status_code == 200, response.text

    during_upload(storage, finish_the_attempt)
    assert capture(client, student_tokens, session_id).status_code == 409
    assert load_session(session_factory, session_id).status == "COMPLETED"
    again = client.post(f"/api/v1/sessions/{session_id}/start", headers=headers)
    assert again.status_code == 409


@pytest.mark.parametrize("before", ["IN_PROGRESS", "TEMP_OFFLINE"])
def test_late_answer_file_does_not_revive_a_terminated_attempt(
    client: TestClient,
    teacher_tokens: dict[str, str],
    proctor_tokens: dict[str, str],
    student_tokens: dict[str, str],
    storage: FakeStorage,
    session_factory: Factory,
    before: str,
) -> None:
    exam = running_exam(client, teacher_tokens, student_tokens, ["IMAGE_FILE", "ESSAY"])
    session_id = exam["session_id"]
    add_staff(client, teacher_tokens, exam["exam_id"], "proctor-a", "PROCTOR")
    set_session(session_factory, session_id, status=before)
    during_upload(storage, lambda: terminate(client, proctor_tokens, session_id))
    question_id = exam["questions"]["IMAGE_FILE"]["id"]
    late = upload(client, student_tokens, session_id, question_id, PNG)
    assert late.status_code == 409, late.text
    assert late.json()["detail"]["code"] == "SESSION_NOT_WRITABLE"
    assert load_session(session_factory, session_id).status == "TERMINATED"


def test_an_attempt_that_never_started_cannot_be_reopened(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: Factory,
) -> None:
    exam = create_published_exam(client, teacher_tokens, requires_identity_check=True)
    assignment_id = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    session_id = client.post(
        "/api/v1/sessions", headers=bearer(student_tokens), json={"assignment_id": assignment_id}
    ).json()["id"]
    run_db(
        session_factory, update(Exam).where(Exam.id == exam["exam_id"]).values(ends_at=utc_now())
    )

    async def worker() -> int:
        async with session_factory() as db:
            return await close_stale_sessions(db)

    assert run(worker()) == 1
    reopened = client.post(
        f"/api/v1/sessions/{session_id}/reopen",
        headers=bearer(teacher_tokens),
        json={"reason": "Студент просит продолжить экзамен.", "minutes": 60},
    )
    assert reopened.status_code == 409
    assert reopened.json()["detail"]["code"] == "SESSION_NEVER_STARTED"
    session = load_session(session_factory, session_id)
    assert (session.status, session.started_at) == ("TERMINATED", None)

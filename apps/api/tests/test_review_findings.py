"""Воспроизведение дефектов из ревью (2026-09-29).

Каждый тест описывает КОРРЕКТНОЕ поведение и помечен xfail(strict=True) со ссылкой на
место в коде: пока дефект есть, тест «ожидаемо падает»; после исправления strict-xfail
превратится в FAILED (XPASS) — тогда маркер нужно снять.
"""

import asyncio
import hashlib
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import update
from sqlalchemy.exc import IntegrityError, MissingGreenlet, StatementError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.maintenance import run_once
from app.models import ExamSession, SessionStatus
from app.timeutils import utc_now
from tests.conftest import FakeStorage, bearer, login
from tests.helpers import assign, event, iso, start_session

GREENLET_AFTER_ROLLBACK = (MissingGreenlet, StatementError)


def multiple_choice_exam(client: TestClient, teacher_tokens: dict[str, str]) -> dict[str, str]:
    bank = client.post(
        "/api/v1/question-banks",
        headers=bearer(teacher_tokens),
        json={"name": f"MC bank {utc_now().timestamp()}"},
    )
    question = client.post(
        "/api/v1/questions",
        headers=bearer(teacher_tokens),
        json={
            "bank_id": bank.json()["id"],
            "question_type": "MULTIPLE_CHOICE",
            "prompt": "Pick the primes",
            "options": [{"text": "2"}, {"text": "4"}, {"text": "5"}],
            "correct_answer": [0, 2],
            "points": 2,
        },
    )
    now = utc_now()
    exam = client.post(
        "/api/v1/exams",
        headers=bearer(teacher_tokens),
        json={
            "title": "MC exam",
            "starts_at": iso(now - timedelta(minutes=5)),
            "ends_at": iso(now + timedelta(hours=2)),
            "duration_minutes": 60,
            "question_ids": [question.json()["id"]],
            "requires_screen_share": False,
            "requires_identity_check": False,
        },
    )
    client.post(f"/api/v1/exams/{exam.json()['id']}/publish", headers=bearer(teacher_tokens))
    return {"exam_id": exam.json()["id"], "question_id": question.json()["id"]}


def autosave(client: TestClient, tokens, session_id: str, question_id: str, value, key: str):  # noqa: ANN001, ANN201
    response = client.patch(
        f"/api/v1/sessions/{session_id}/answers",
        headers=bearer(tokens),
        json={
            "question_id": question_id,
            "value": value,
            "expected_version": 0,
            "idempotency_key": key,
        },
    )
    assert response.status_code == 200, response.text
    return response


def test_submit_survives_malformed_multiple_choice_answer(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """Значение неверной формы (сохранённое до проверки формы в autosave или правкой БД)
    оценивается как неверное: submit не падает 500."""
    from app.models import StudentAnswer

    exam = multiple_choice_exam(client, teacher_tokens)
    assignment_id = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    session_id = start_session(client, student_tokens, assignment_id)["session_id"]

    async def store_malformed() -> None:
        async with session_factory() as db:
            db.add(
                StudentAnswer(
                    session_id=session_id,
                    question_id=exam["question_id"],
                    value_json=[[0], [2]],
                    version=1,
                )
            )
            await db.commit()

    asyncio.run(store_malformed())
    submitted = client.post(f"/api/v1/sessions/{session_id}/submit", headers=bearer(student_tokens))
    assert submitted.status_code == 200
    assert submitted.json()["score_earned"] == 0


def test_worker_is_not_blocked_by_one_poisoned_session(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Сбой автооценивания одной сессии не откатывает остальные и не останавливает цикл.

    Ответ неверной формы пишется в БД напрямую (данные до появления проверки формы в
    autosave), а оценивание «отравленной» сессии принудительно падает — независимо от того,
    насколько устойчив сам grading.
    """
    import app.maintenance as maintenance
    from app.models import StudentAnswer

    exam = multiple_choice_exam(client, teacher_tokens)
    other_tokens = login(client, "student-a2@example.edu")
    poisoned = start_session(
        client, student_tokens, assign(client, teacher_tokens, exam["exam_id"], "student-a")
    )["session_id"]
    healthy = start_session(
        client, other_tokens, assign(client, teacher_tokens, exam["exam_id"], "student-a2")
    )["session_id"]
    real_grade = maintenance.grade_session

    async def poisoned_grade(db: AsyncSession, session: ExamSession) -> None:
        if session.id == poisoned:
            raise TypeError("unhashable type: 'list'")
        await real_grade(db, session)

    monkeypatch.setattr(maintenance, "grade_session", poisoned_grade)

    async def expire_and_run() -> tuple[dict[str, int], str, str, str | None]:
        async with session_factory() as db:
            db.add(
                StudentAnswer(
                    session_id=poisoned,
                    question_id=exam["question_id"],
                    value_json=[[0], [2]],
                    version=1,
                )
            )
            await db.execute(
                update(ExamSession)
                .where(ExamSession.id.in_([poisoned, healthy]))
                .values(server_deadline=utc_now() - timedelta(minutes=10))
            )
            await db.commit()
        results = await run_once(FakeStorage())  # type: ignore[arg-type]
        async with session_factory() as db:
            healthy_row = await db.get(ExamSession, healthy)
            poisoned_row = await db.get(ExamSession, poisoned)
            return results, healthy_row.status, poisoned_row.status, poisoned_row.grading_status

    results, healthy_status, poisoned_status, poisoned_grading = asyncio.run(expire_and_run())
    assert healthy_status == SessionStatus.COMPLETED
    assert results["finalized"] == 2
    # «Отравленная» сессия тоже закрыта: ответы ждут ручной проверки.
    assert poisoned_status == SessionStatus.COMPLETED
    assert poisoned_grading == "PENDING_MANUAL"
    assert all(value >= 0 for value in results.values())


def fail_once(monkeypatch: pytest.MonkeyPatch, method: str) -> None:
    """Имитация параллельной вставки: следующий AsyncSession.<method> бросает IntegrityError."""
    original = getattr(AsyncSession, method)
    armed = {"value": True}

    async def wrapper(self, *args, **kwargs):  # noqa: ANN001, ANN202
        if armed["value"]:
            armed["value"] = False
            raise IntegrityError("INSERT (simulated race)", {}, Exception("Duplicate entry"))
        return await original(self, *args, **kwargs)

    monkeypatch.setattr(AsyncSession, method, wrapper)


def test_policy_version_race_is_retried(
    client: TestClient, admin_tokens: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    fail_once(monkeypatch, "flush")
    created = client.post(
        "/api/v1/policies",
        headers=bearer(admin_tokens),
        json={"name": "Race", "mode": "HYBRID", "risk_profile": "BALANCED"},
    )
    assert created.status_code == 201


def test_evidence_idempotency_race_returns_conflict_not_500(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from tests.helpers import create_published_exam

    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    session_id = start_session(
        client, student_tokens, assign(client, teacher_tokens, exam["exam_id"], "student-a")
    )["session_id"]
    client.post(
        f"/api/v1/sessions/{session_id}/events",
        headers=bearer(student_tokens),
        json={"events": [event(1, "PHONE_DETECTED", source="client_ai", confidence=0.9)]},
    )
    body = b"clip"
    now = utc_now()
    fail_once(monkeypatch, "commit")
    created = client.post(
        f"/api/v1/sessions/{session_id}/evidence",
        headers=bearer(student_tokens),
        json={
            "idempotency_key": "race-evidence-01",
            "media_type": "video/webm",
            "codec": "VP9",
            "sha256": hashlib.sha256(body).hexdigest(),
            "size_bytes": len(body),
            "duration_ms": 10_000,
            "started_at": iso(now - timedelta(seconds=5)),
            "ended_at": iso(now + timedelta(seconds=5)),
            "trigger_event_ids": ["1"],
        },
    )
    assert created.status_code in {201, 409}


def test_platonus_sync_idempotency_race_returns_conflict_not_500(
    client: TestClient, admin_tokens: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    connection = client.post(
        "/api/v1/integrations",
        headers=bearer(admin_tokens),
        json={
            "provider": "PLATONUS",
            "name": "Race Platonus",
            "endpoint": "https://platonus.example.edu/api",
        },
    )
    fail_once(monkeypatch, "flush")
    synced = client.post(
        "/api/v1/integrations/platonus/sync",
        headers=bearer(admin_tokens),
        json={
            "connection_id": connection.json()["id"],
            "idempotency_key": "race-sync-0001",
            "entities": [{"entity_type": "STUDENT", "external_id": "s-1", "payload": {}}],
        },
    )
    assert synced.status_code in {200, 409}


def test_foreign_teacher_cannot_read_or_extend_question_bank(
    client: TestClient, teacher_tokens: dict[str, str], other_teacher_tokens: dict[str, str]
) -> None:
    from tests.helpers import create_published_exam

    exam = create_published_exam(client, teacher_tokens)
    foreign = bearer(other_teacher_tokens)
    assert client.get(f"/api/v1/exams/{exam['exam_id']}", headers=foreign).status_code == 404
    listed = client.get(f"/api/v1/question-banks/{exam['bank_id']}/questions", headers=foreign)
    assert listed.status_code == 404 or all(
        "correct_answer_json" not in item for item in listed.json()
    )
    added = client.post(
        "/api/v1/questions",
        headers=foreign,
        json={"bank_id": exam["bank_id"], "question_type": "ESSAY", "prompt": "x", "points": 1},
    )
    assert added.status_code in {403, 404}


def test_idempotency_keys_are_case_sensitive(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    from tests.helpers import create_published_exam

    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    session_id = start_session(
        client, student_tokens, assign(client, teacher_tokens, exam["exam_id"], "student-a")
    )["session_id"]
    autosave(
        client,
        student_tokens,
        session_id,
        exam["question_id"],
        exam["wrong_option_id"],
        "Key-AbCdEfGh",
    )
    second = client.patch(
        f"/api/v1/sessions/{session_id}/answers",
        headers=bearer(student_tokens),
        json={
            "question_id": exam["question_id"],
            "value": exam["correct_option_id"],
            "expected_version": 1,
            "idempotency_key": "key-abcdefgh",
        },
    )
    assert second.status_code == 200, second.text
    assert second.json()["version"] == 2


def test_invalid_policy_settings_are_rejected_not_breaking_session_start(
    client: TestClient,
    admin_tokens: dict[str, str],
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
) -> None:
    from tests.helpers import create_published_exam

    policy = client.post(
        "/api/v1/policies",
        headers=bearer(admin_tokens),
        json={"name": "Typo", "settings": {"offline_terminate_minutes": "15 min"}},
    )
    if policy.status_code == 422:  # исправленное поведение: отказ на входе
        return
    client.post(f"/api/v1/policies/{policy.json()['id']}/activate", headers=bearer(admin_tokens))
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment_id = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    created = client.post(
        "/api/v1/sessions", headers=bearer(student_tokens), json={"assignment_id": assignment_id}
    )
    assert created.status_code == 201

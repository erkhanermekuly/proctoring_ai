"""Worker (фаза B): условный TEMP_OFFLINE, только политики TERMINATE, закрытие окна,
устойчивость цикла к сбою задачи и файл heartbeat."""

from datetime import timedelta
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

import app.maintenance as maintenance
from app.models import Exam, ExamSession, SessionStatus
from app.timeutils import utc_now
from tests.conftest import FakeStorage, bearer
from tests.helpers import assign, create_published_exam
from tests.helpers_proctoring import run, running_session


def set_session(factory: async_sessionmaker[AsyncSession], session_id: str, **values) -> None:  # noqa: ANN003
    async def apply() -> None:
        async with factory() as db:
            await db.execute(
                update(ExamSession).where(ExamSession.id == session_id).values(**values)
            )
            await db.commit()

    run(apply())


def status_of(factory: async_sessionmaker[AsyncSession], session_id: str) -> ExamSession:
    async def load() -> ExamSession:
        async with factory() as db:
            return await db.get(ExamSession, session_id)

    return run(load())


def test_mark_offline_does_not_overwrite_fresh_heartbeat(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session_id = running_session(client, teacher_tokens, student_tokens)["session_id"]
    set_session(session_factory, session_id, last_heartbeat_at=utc_now() - timedelta(minutes=2))
    original_commit = AsyncSession.commit
    armed = {"value": True}

    async def heartbeat_races_worker(self: AsyncSession) -> None:
        await original_commit(self)
        if armed["value"]:
            # Heartbeat пришёл после выборки кандидатов, но до UPDATE.
            armed["value"] = False
            async with session_factory() as other:
                await other.execute(
                    update(ExamSession)
                    .where(ExamSession.id == session_id)
                    .values(last_heartbeat_at=utc_now())
                )
                await original_commit(other)

    monkeypatch.setattr(AsyncSession, "commit", heartbeat_races_worker)

    async def cycle() -> int:
        async with session_factory() as db:
            return await maintenance.mark_offline_sessions(db)

    assert run(cycle()) == 0
    monkeypatch.setattr(AsyncSession, "commit", original_commit)
    assert status_of(session_factory, session_id).status == SessionStatus.IN_PROGRESS


def test_offline_policy_only_terminates_terminate_policies(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    session_id = running_session(client, teacher_tokens, student_tokens)["session_id"]
    set_session(
        session_factory,
        session_id,
        status=SessionStatus.TEMP_OFFLINE,
        last_heartbeat_at=utc_now() - timedelta(hours=2),
    )

    async def cycle() -> int:
        async with session_factory() as db:
            return await maintenance.apply_offline_policy(db)

    # Политика по умолчанию — CONTINUE: сессия остаётся во временном офлайне.
    assert run(cycle()) == 0
    assert status_of(session_factory, session_id).status == SessionStatus.TEMP_OFFLINE


def test_unstarted_sessions_close_after_exam_window(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment_id = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    created = client.post(
        "/api/v1/sessions", headers=bearer(student_tokens), json={"assignment_id": assignment_id}
    )
    session_id = created.json()["id"]

    async def close_window() -> int:
        async with session_factory() as db:
            await db.execute(
                update(Exam)
                .where(Exam.id == exam["exam_id"])
                .values(ends_at=utc_now() - timedelta(minutes=1))
            )
            await db.commit()
            return await maintenance.close_stale_sessions(db)

    assert run(close_window()) == 1
    closed = status_of(session_factory, session_id)
    assert closed.status == SessionStatus.TERMINATED
    assert closed.termination_reason == "WINDOW_CLOSED"
    assert closed.grading_status is None


def test_cycle_survives_failing_task_and_heartbeat_file(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    async def broken(_: AsyncSession) -> int:
        raise RuntimeError("storage is down")

    original = maintenance.maintenance_tasks

    def with_broken(storage):  # noqa: ANN001, ANN202
        tasks = original(storage)
        return [("broken", broken), *tasks]

    monkeypatch.setattr(maintenance, "maintenance_tasks", with_broken)
    results = run(maintenance.run_once(FakeStorage()))  # type: ignore[arg-type]
    assert results["broken"] == -1
    assert {"offline", "finalized", "terminated", "window_closed", "evidence_purged"} <= set(
        results
    )
    assert all(value >= 0 for name, value in results.items() if name != "broken")

    target = tmp_path / "worker-heartbeat"
    monkeypatch.setenv("WORKER_HEARTBEAT_FILE", str(target))
    maintenance.write_heartbeat()
    assert abs(int(target.read_text()) - int(utc_now().timestamp())) <= 2

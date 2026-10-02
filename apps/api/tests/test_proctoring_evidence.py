"""Evidence (фаза B): поздняя загрузка после сдачи, срок из политики, сигнатура контейнера,
ключ объекта по ТЗ §21, legal hold по решениям и очистка зависших PENDING."""

from datetime import datetime, timedelta

from fastapi.testclient import TestClient
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.evidence_retention import purge_expired_evidence, purge_stale_pending_evidence
from app.models import (
    Appeal,
    EvidenceArtifact,
    ExamSession,
    IncidentStatus,
    ProctoringIncident,
    uuid_str,
)
from app.timeutils import as_utc, utc_now
from tests.conftest import FakeStorage, bearer
from tests.helpers_proctoring import (
    WEBM_HEADER,
    ai_event,
    create_clip,
    post_events,
    run,
    running_session,
    upload_clip,
)


def test_policy_retention_key_signature_and_late_upload(
    client: TestClient,
    admin_tokens: dict[str, str],
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
    storage: FakeStorage,
) -> None:
    policy = client.post(
        "/api/v1/policies",
        headers=bearer(admin_tokens),
        json={"name": "Short retention", "settings": {"retention_days": 14}},
    )
    client.post(f"/api/v1/policies/{policy.json()['id']}/activate", headers=bearer(admin_tokens))
    info = running_session(client, teacher_tokens, student_tokens)
    session_id = info["session_id"]
    post_events(client, student_tokens, session_id, ai_event(1, "PHONE_DETECTED"))
    body = WEBM_HEADER + b"late clip"
    created = create_clip(
        client, student_tokens, session_id, key="late-clip-0001", triggers=["1"], body=body
    )
    assert created.status_code == 201, created.text
    expires = as_utc(datetime.fromisoformat(created.json()["expires_at"].replace("Z", "+00:00")))
    assert timedelta(days=13) < expires - utc_now() <= timedelta(days=14)
    # Клип снят до сдачи, загрузка — после: принимается в течение 10 минут.
    submitted = client.post(f"/api/v1/sessions/{session_id}/submit", headers=bearer(student_tokens))
    assert submitted.status_code == 200
    wrong = upload_clip(client, student_tokens, session_id, created.json()["id"], b"x" * len(body))
    assert wrong.status_code in {415, 422}
    uploaded = upload_clip(client, student_tokens, session_id, created.json()["id"], body)
    assert uploaded.status_code == 204, uploaded.text
    [key] = storage.objects
    assert key.startswith(f"tenant/org-a/exam/{info['exam_id']}/session/{session_id}/")
    assert key.endswith(f"/{created.json()['id']}.webm") and "/no-incident/" not in key
    another = create_clip(
        client, student_tokens, session_id, key="late-clip-0002", triggers=["1"], body=body
    )
    assert another.status_code == 201

    async def age_submission() -> None:
        async with session_factory() as db:
            await db.execute(
                update(ExamSession)
                .where(ExamSession.id == session_id)
                .values(submitted_at=utc_now() - timedelta(minutes=11))
            )
            await db.commit()

    run(age_submission())
    late = create_clip(
        client, student_tokens, session_id, key="late-clip-0003", triggers=["1"], body=body
    )
    assert late.status_code == 409
    assert late.json()["detail"]["code"] == "EVIDENCE_NOT_ACCEPTED"


def seed_artifact(db: AsyncSession, session_id: str, *, status: str = "AVAILABLE", **values):  # noqa: ANN003, ANN201
    now = utc_now()
    artifact = EvidenceArtifact(
        id=uuid_str(),
        organization_id="org-a",
        session_id=session_id,
        idempotency_key=uuid_str()[:32],
        object_key=f"tenant/org-a/test/{uuid_str()}.webm",
        status=status,
        media_type="video/webm",
        codec="VP9",
        sha256="0" * 64,
        size_bytes=10,
        duration_ms=10_000,
        started_at=now - timedelta(days=40),
        ended_at=now - timedelta(days=40),
        trigger_event_ids=[],
        expires_at=values.pop("expires_at", now - timedelta(days=1)),
        **values,
    )
    db.add(artifact)
    return artifact


def test_legal_hold_follows_appeal_decisions(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    session_id = running_session(client, teacher_tokens, student_tokens)["session_id"]
    post_events(client, student_tokens, session_id, ai_event(1, "PHONE_DETECTED"))
    storage = FakeStorage()

    async def scenario() -> list[tuple[int, str]]:
        outcomes = []
        async with session_factory() as db:
            incident = await db.scalar(
                select(ProctoringIncident).where(ProctoringIncident.session_id == session_id)
            )
            artifact = seed_artifact(db, session_id)
            incident.status = IncidentStatus.APPEALED
            await db.commit()
            outcomes.append((await purge_expired_evidence(db, storage), artifact.status))
            incident.status = IncidentStatus.RESOLVED
            db.add(
                Appeal(
                    organization_id="org-a",
                    incident_id=incident.id,
                    session_id=session_id,
                    student_id="student-a",
                    rationale="Апелляция",
                    status="UPHELD",
                    resolved_at=utc_now() - timedelta(days=2),
                )
            )
            await db.commit()
            # UPHELD: удержание ещё retention_days (по умолчанию 14) после решения.
            outcomes.append((await purge_expired_evidence(db, storage), artifact.status))
            assert as_utc(artifact.expires_at) > utc_now() + timedelta(days=10)
            await db.execute(
                update(Appeal).where(Appeal.incident_id == incident.id).values(status="OVERTURNED")
            )
            await db.execute(
                update(EvidenceArtifact)
                .where(EvidenceArtifact.id == artifact.id)
                .values(expires_at=utc_now() - timedelta(minutes=1))
            )
            await db.commit()
            outcomes.append((await purge_expired_evidence(db, storage), artifact.status))
        return outcomes

    assert run(scenario()) == [(0, "AVAILABLE"), (0, "AVAILABLE"), (1, "DELETED")]
    assert len(storage.removed) == 1


def test_expired_pending_and_stale_uploads_remove_objects(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    session_id = running_session(client, teacher_tokens, student_tokens)["session_id"]
    storage = FakeStorage()

    async def scenario() -> tuple[int, int, list[str]]:
        async with session_factory() as db:
            expired = seed_artifact(db, session_id, status="PENDING")
            stale = seed_artifact(
                db,
                session_id,
                status="PENDING",
                expires_at=utc_now() + timedelta(days=5),
                created_at=utc_now() - timedelta(days=2),
            )
            await db.commit()
            keys = [expired.object_key, stale.object_key]
            purged = await purge_expired_evidence(db, storage)
            cleaned = await purge_stale_pending_evidence(db, storage)
            return purged, cleaned, keys

    purged, cleaned, keys = run(scenario())
    assert (purged, cleaned) == (1, 1)
    assert sorted(storage.removed) == sorted(keys)


def test_confirmed_incident_holds_evidence_only_for_the_appeal_window(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """Подтверждённый инцидент удерживает запись до конца окна апелляции (retention_days
    после решения, по умолчанию 14); после него запись удаляется, апелляция не принимается."""
    session_id = running_session(client, teacher_tokens, student_tokens)["session_id"]
    post_events(client, student_tokens, session_id, ai_event(1, "PHONE_DETECTED"))
    storage = FakeStorage()

    async def scenario(decided_days_ago: int) -> tuple[int, str]:
        async with session_factory() as db:
            incident = await db.scalar(
                select(ProctoringIncident).where(ProctoringIncident.session_id == session_id)
            )
            artifact = seed_artifact(db, session_id)
            incident.status = IncidentStatus.CONFIRMED
            incident.updated_at = utc_now() - timedelta(days=decided_days_ago)
            await db.commit()
            return await purge_expired_evidence(db, storage), artifact.status

    # Решение 3 дня назад: окно апелляции ещё открыто — запись удерживается.
    assert run(scenario(3)) == (0, "AVAILABLE")
    # Решение 15 дней назад: окно закрыто — запись удаляется.
    assert run(scenario(15)) == (1, "DELETED")
    assert len(storage.removed) == 1

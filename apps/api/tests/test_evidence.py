import asyncio
import hashlib
from datetime import timedelta

from fastapi.testclient import TestClient
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.evidence_retention import purge_expired_evidence
from app.models import EvidenceArtifact, ProctoringIncident
from app.timeutils import utc_now
from tests.conftest import FakeStorage, bearer, login
from tests.helpers import assign, create_published_exam, event, iso, start_session

# Минимальная сигнатура WebM (EBML): сервер проверяет контейнер загружаемого клипа.
WEBM_HEADER = b"\x1a\x45\xdf\xa3"


def create_evidence(client: TestClient, tokens, session_id: str, key: str, body: bytes):  # noqa: ANN001
    events = client.post(
        f"/api/v1/sessions/{session_id}/events",
        headers=bearer(tokens),
        json={"events": [event(1, "MULTIPLE_FACES", source="client_ai", confidence=0.95)]},
    )
    assert events.status_code == 200, events.text
    incidents = client.get(f"/api/v1/sessions/{session_id}/sync-state", headers=bearer(tokens))
    assert incidents.status_code == 200
    now = utc_now()
    return client.post(
        f"/api/v1/sessions/{session_id}/evidence",
        headers=bearer(tokens),
        json={
            "idempotency_key": key,
            "media_type": "video/webm",
            "codec": "VP9",
            "sha256": hashlib.sha256(body).hexdigest(),
            "size_bytes": len(body),
            "duration_ms": 14_000,
            "started_at": iso(now - timedelta(seconds=7)),
            "ended_at": iso(now + timedelta(seconds=7)),
            "trigger_event_ids": [],
        },
    )


def test_parallel_sessions_create_evidence_without_object_key_collision(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """Регресс: object_key="pending" при INSERT нарушал уникальность при параллельных запросах."""
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    other_tokens = login(client, "student-a2@example.edu")
    first_assignment = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    second_assignment = assign(client, teacher_tokens, exam["exam_id"], "student-a2")
    first_session = start_session(client, student_tokens, first_assignment)["session_id"]
    second_session = start_session(client, other_tokens, second_assignment)["session_id"]

    async def trigger_id(session_id: str) -> str:
        async with session_factory() as db:
            from app.models import ProctoringEvent

            return await db.scalar(
                select(ProctoringEvent.id).where(ProctoringEvent.session_id == session_id)
            )

    for tokens, session_id, key in (
        (student_tokens, first_session, "evidence-0001"),
        (other_tokens, second_session, "evidence-0001"),
    ):
        client.post(
            f"/api/v1/sessions/{session_id}/events",
            headers=bearer(tokens),
            json={"events": [event(1, "MULTIPLE_FACES", source="client_ai", confidence=0.95)]},
        )
        body = WEBM_HEADER + b"clip-" + session_id.encode()
        now = utc_now()
        created = client.post(
            f"/api/v1/sessions/{session_id}/evidence",
            headers=bearer(tokens),
            json={
                "idempotency_key": key,
                "media_type": "video/webm",
                "codec": "VP9",
                "sha256": hashlib.sha256(body).hexdigest(),
                "size_bytes": len(body),
                "duration_ms": 14_000,
                "started_at": iso(now - timedelta(seconds=7)),
                "ended_at": iso(now + timedelta(seconds=7)),
                # Клиентский sequence number вместо серверного id.
                "trigger_event_ids": ["1"],
            },
        )
        assert created.status_code == 201, created.text
        assert created.json()["status"] == "PENDING"
        assert created.json()["trigger_event_ids"] == [asyncio.run(trigger_id(session_id))]
        unknown = client.post(
            f"/api/v1/sessions/{session_id}/evidence",
            headers=bearer(tokens),
            json={
                "idempotency_key": key + "-unknown",
                "media_type": "video/webm",
                "codec": "VP9",
                "sha256": hashlib.sha256(body).hexdigest(),
                "size_bytes": len(body),
                "duration_ms": 14_000,
                "started_at": iso(now - timedelta(seconds=7)),
                "ended_at": iso(now + timedelta(seconds=7)),
                "trigger_event_ids": ["999"],
            },
        )
        assert unknown.status_code == 422
        replay = client.post(
            f"/api/v1/sessions/{session_id}/evidence",
            headers=bearer(tokens),
            json={
                "idempotency_key": key,
                "media_type": "video/webm",
                "codec": "VP9",
                "sha256": hashlib.sha256(body).hexdigest(),
                "size_bytes": len(body),
                "duration_ms": 14_000,
                "started_at": iso(now - timedelta(seconds=7)),
                "ended_at": iso(now + timedelta(seconds=7)),
                "trigger_event_ids": [asyncio.run(trigger_id(session_id))],
            },
        )
        # Повтор с тем же ключом идемпотентен: 200 и тот же объект.
        assert replay.status_code == 200
        assert replay.json()["id"] == created.json()["id"]

    async def keys() -> list[str]:
        async with session_factory() as db:
            return sorted(await db.scalars(select(EvidenceArtifact.object_key)))

    stored = asyncio.run(keys())
    assert len(stored) == 2 and "pending" not in stored


def test_retention_respects_legal_hold(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
    storage: FakeStorage,
) -> None:
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment_id = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    session_id = start_session(client, student_tokens, assignment_id)["session_id"]
    client.post(
        f"/api/v1/sessions/{session_id}/events",
        headers=bearer(student_tokens),
        json={"events": [event(1, "PHONE_DETECTED", source="client_ai", confidence=0.9)]},
    )

    async def trigger_id() -> str:
        async with session_factory() as db:
            from app.models import ProctoringEvent

            return await db.scalar(
                select(ProctoringEvent.id).where(ProctoringEvent.session_id == session_id)
            )

    body = WEBM_HEADER + b"phone-clip"
    now = utc_now()
    created = client.post(
        f"/api/v1/sessions/{session_id}/evidence",
        headers=bearer(student_tokens),
        json={
            "idempotency_key": "hold-0001",
            "media_type": "video/webm",
            "codec": "VP9",
            "sha256": hashlib.sha256(body).hexdigest(),
            "size_bytes": len(body),
            "duration_ms": 14_000,
            "started_at": iso(now - timedelta(seconds=7)),
            "ended_at": iso(now + timedelta(seconds=7)),
            "trigger_event_ids": [asyncio.run(trigger_id())],
        },
    )
    evidence_id = created.json()["id"]
    upload = client.put(
        f"/api/v1/sessions/{session_id}/evidence/{evidence_id}/content",
        headers={**bearer(student_tokens), "Content-Type": "video/webm"},
        content=body,
    )
    assert upload.status_code == 204
    incident_id = client.get(
        f"/api/v1/sessions/{session_id}/incidents", headers=bearer(teacher_tokens)
    ).json()[0]["id"]
    confirmed = client.post(
        f"/api/v1/incidents/{incident_id}/review",
        headers=bearer(teacher_tokens),
        json={
            "decision": "CONFIRMED",
            "rationale": "Телефон виден на записи несколько секунд.",
            "idempotency_key": "hold-review-0001",
        },
    )
    assert confirmed.status_code == 200

    async def expire_and_purge() -> tuple[int, str]:
        async with session_factory() as db:
            await db.execute(
                update(EvidenceArtifact).values(expires_at=utc_now() - timedelta(days=1))
            )
            await db.commit()
            removed = await purge_expired_evidence(db, storage)
            artifact = await db.get(EvidenceArtifact, evidence_id)
            return removed, artifact.status

    # Подтверждённый инцидент удерживает доказательства до конца окна апелляции:
    # срок хранения строки сдвигается на эту дату.
    assert asyncio.run(expire_and_purge()) == (0, "AVAILABLE")

    async def release_hold_and_purge() -> tuple[int, str]:
        async with session_factory() as db:
            # Спор закрыт без UPHELD (удержание снято) и срок хранения прошёл.
            await db.execute(update(ProctoringIncident).values(status="RESOLVED"))
            await db.execute(
                update(EvidenceArtifact).values(expires_at=utc_now() - timedelta(minutes=1))
            )
            await db.commit()
            removed = await purge_expired_evidence(db, storage)
            artifact = await db.get(EvidenceArtifact, evidence_id)
            return removed, artifact.status

    assert asyncio.run(release_hold_and_purge()) == (1, "DELETED")
    assert len(storage.removed) == 1
    assert storage.removed[0].startswith(
        f"tenant/org-a/exam/{exam['exam_id']}/session/{session_id}/"
    )
    assert storage.removed[0].endswith(f"/{evidence_id}.webm")

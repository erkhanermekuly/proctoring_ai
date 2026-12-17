import asyncio
from datetime import timedelta

from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.evidence_retention import purge_expired_evidence
from app.models import EvidenceArtifact, Exam, ExamAssignment, ExamSession, utc_now


class FakeStorage:
    def __init__(self) -> None:
        self.removed: list[str] = []

    def remove(self, object_key: str) -> None:
        self.removed.append(object_key)


def test_retention_marks_expired_evidence_deleted(
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async def run() -> tuple[int, str, list[str]]:
        async with session_factory() as db:
            # Настоящие родительские строки: MySQL проверяет внешние ключи (SQLite — нет),
            # а связей relationship() между этими моделями нет, поэтому порядок INSERT
            # задаётся явными flush.
            now = utc_now()
            db.add(
                Exam(
                    id="retention-exam",
                    organization_id="org-a",
                    title="Retention",
                    starts_at=now - timedelta(days=3),
                    ends_at=now - timedelta(days=2),
                    duration_minutes=60,
                    created_by="teacher-a",
                )
            )
            await db.flush()
            db.add(
                ExamAssignment(
                    id="retention-assignment",
                    organization_id="org-a",
                    exam_id="retention-exam",
                    student_id="student-a",
                    assigned_by="teacher-a",
                )
            )
            await db.flush()
            session = ExamSession(
                id="retention-session",
                organization_id="org-a",
                exam_id="retention-exam",
                assignment_id="retention-assignment",
                student_id="student-a",
                attempt_number=1,
            )
            db.add(session)
            await db.flush()
            artifact = EvidenceArtifact(
                id="expired-evidence",
                organization_id="org-a",
                session_id=session.id,
                idempotency_key="expired-upload",
                object_key="org-a/retention-session/expired-evidence",
                status="AVAILABLE",
                media_type="video/webm",
                codec="VP9",
                sha256="0" * 64,
                size_bytes=10,
                duration_ms=10_000,
                started_at=now - timedelta(days=2),
                ended_at=now - timedelta(days=2),
                trigger_event_ids=["event"],
                expires_at=now - timedelta(days=1),
            )
            db.add(artifact)
            await db.commit()
            storage = FakeStorage()
            count = await purge_expired_evidence(db, storage)  # type: ignore[arg-type]
            await db.refresh(artifact)
            return count, artifact.status, storage.removed

    assert asyncio.run(run()) == (
        1,
        "DELETED",
        ["org-a/retention-session/expired-evidence"],
    )

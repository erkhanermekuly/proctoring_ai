"""Test data for load tests and restore drills — TEST STACKS ONLY.

Runs inside the API container with the application's own models, runtime DB account (DML only)
and MinIO application account, so it does not depend on admin UI flows (forced password change,
MFA) of the bootstrap administrator:

    docker compose -p <test-project> --env-file <env> -f infra/docker/compose.yml \
      exec -T -e LOAD_STUDENT_PASSWORD api python - load 50 < tests/load/seed.py
    docker compose ... exec -T api python - drill < tests/load/seed.py

``load-hybrid`` also needs LOAD_MFA_SECRET (base32, shared by the students: MFA is mandatory in the
local profiles) and LOAD_FACE_B64 (a JPEG of a synthetic face; its template becomes the approved
reference of every student, the same picture is PROBE_IMAGE of k6). An environment variable of
``docker exec`` is limited to 128 KB, so put a larger picture in front of the script:
``(echo "import os; os.environ['LOAD_FACE_B64']='$(base64 -w0 face.jpg)'"; cat tests/load/seed.py)``.

Modes (organization: SEED_ORGANIZATION_SLUG, default "university", created by bootstrap):
  load N   N students ``load-<i>@example.edu`` (password from LOAD_STUDENT_PASSWORD, >= 12 chars),
           a published exam open for 3 hours without camera/identity requirements, assignments.
  load-hybrid N  the same for a HYBRID_IDENTITY stack: MFA and an approved face reference.
  drill    staff + two students, an exam, a submitted session (answers, events, evidence clip in
           MinIO) and an in-progress session with identity photos: representative data for
           infra/backup drills (Cyrillic names included).
Prints one JSON line with the created identifiers.
"""

import asyncio
import base64
import functools
import hashlib
import io
import json
import os
import secrets
import sys
from datetime import timedelta

from sqlalchemy import select

from app.db import SessionFactory
from app.evidence_storage import get_evidence_storage
from app.face_engine import get_face_engine, seal_embedding
from app.mfa import MfaState, seal_state
from app.models import (
    AnswerOption,
    AnswerRevision,
    EvidenceArtifact,
    Exam,
    ExamAssignment,
    ExamQuestion,
    ExamSection,
    ExamSession,
    ExamStatus,
    FaceReference,
    IdentityCheck,
    Organization,
    ProctoringEvent,
    Question,
    QuestionBank,
    Role,
    SessionStatus,
    StudentAnswer,
    User,
)
from app.security import hash_password
from app.timeutils import utc_now

ORG_SLUG = os.environ.get("SEED_ORGANIZATION_SLUG", "university")


async def organization_and_roles(db) -> tuple[Organization, dict[str, Role]]:  # noqa: ANN001
    organization = await db.scalar(select(Organization).where(Organization.slug == ORG_SLUG))
    if organization is None:
        raise SystemExit(f"organization {ORG_SLUG!r} not found: run the bootstrap job first")
    roles = {
        role.code: role
        for role in await db.scalars(select(Role).where(Role.organization_id == organization.id))
    }
    return organization, roles


@functools.lru_cache(maxsize=4)
def password_hash(password: str) -> str:
    # One hash for all load accounts: thousands of them share the password anyway.
    return hash_password(password)


async def user(db, organization, role, email: str, name: str, password: str) -> User:  # noqa: ANN001
    existing = await db.scalar(
        select(User).where(User.organization_id == organization.id, User.email == email)
    )
    if existing is not None:
        return existing
    created = User(
        organization_id=organization.id,
        email=email,
        full_name=name,
        password_hash=password_hash(password),
        roles=[role],
    )
    db.add(created)
    await db.flush()
    return created


async def exam_with_questions(db, organization, author, title: str, count: int, **flags) -> tuple:  # noqa: ANN001, ANN003
    bank = QuestionBank(
        organization_id=organization.id,
        name=f"{title} bank {secrets.token_hex(3)}",
        created_by=author.id,
    )
    db.add(bank)
    await db.flush()
    questions = []
    for index in range(count):
        question = Question(
            organization_id=organization.id,
            bank_id=bank.id,
            question_type="SINGLE_CHOICE",
            prompt=f"{title}: question {index + 1}",
            correct_answer_json=1,
            points=1,
            created_by=author.id,
        )
        db.add(question)
        await db.flush()
        for position, text in enumerate(("A", "B", "C")):
            db.add(AnswerOption(question_id=question.id, text=text, position=position))
        questions.append(question)
    now = utc_now()
    exam = Exam(
        organization_id=organization.id,
        title=title,
        status=ExamStatus.PUBLISHED,
        starts_at=now - timedelta(minutes=2),
        ends_at=now + timedelta(hours=3),
        duration_minutes=60,
        max_attempts=5,
        created_by=author.id,
        **flags,
    )
    db.add(exam)
    await db.flush()
    section = ExamSection(exam_id=exam.id, title="Section 1", position=0)
    db.add(section)
    await db.flush()
    for position, question in enumerate(questions):
        db.add(
            ExamQuestion(
                exam_id=exam.id, question_id=question.id, section_id=section.id, position=position
            )
        )
    await db.flush()
    return exam, questions


def approved_face() -> dict:
    """The approved reference (HYB-03) made from LOAD_FACE_B64: a template without the photo."""
    picture = base64.b64decode(os.environ.get("LOAD_FACE_B64", ""))
    engine = get_face_engine()
    analysis = engine.analyze(picture) if engine and picture else None
    if analysis is None or analysis.embedding is None:
        raise SystemExit("LOAD_FACE_B64 with one clear face and the face models are required")
    return dict(
        status="ACTIVE",
        object_key=None,
        media_type="image/jpeg",
        sha256=hashlib.sha256(picture).hexdigest(),
        size_bytes=len(picture),
        embedding_encrypted=seal_embedding(analysis.embedding),
        model_version=engine.model_version,
        consent_version="load-test",
        source="IN_PERSON",
    )


async def seed_load(count: int, *, hybrid: bool = False) -> dict:
    password = os.environ.get("LOAD_STUDENT_PASSWORD", "")
    if len(password) < 12:
        raise SystemExit("LOAD_STUDENT_PASSWORD (>= 12 characters) is required")
    secret = os.environ.get("LOAD_MFA_SECRET", "")
    if hybrid and not secret:
        raise SystemExit("LOAD_MFA_SECRET (base32) is required")
    face = approved_face() if hybrid else None
    async with SessionFactory() as db:
        organization, roles = await organization_and_roles(db)
        teacher = await user(
            db, organization, roles["TEACHER"], "load-teacher@example.edu", "Load Teacher", password
        )
        exam, _ = await exam_with_questions(
            db,
            organization,
            teacher,
            "Load test exam",
            20,
            requires_camera=False,
            requires_microphone=False,
            requires_screen_share=False,
            requires_identity_check=False,
        )
        for index in range(1, count + 1):
            student = await user(
                db,
                organization,
                roles["STUDENT"],
                f"load-{index}@example.edu",
                f"Load Student {index}",
                password,
            )
            if face and student.mfa_enabled_at is None:
                student.mfa_secret_encrypted = seal_state(MfaState(secret=secret))
                student.mfa_enabled_at = student.face_enrolled_at = utc_now()
                db.add(FaceReference(organization_id=organization.id, user_id=student.id, **face))
            db.add(
                ExamAssignment(
                    organization_id=organization.id,
                    exam_id=exam.id,
                    student_id=student.id,
                    assigned_by=teacher.id,
                )
            )
        await db.commit()
        return {"mode": "load", "exam_id": exam.id, "students": count}


def object_key(organization_id: str, exam_id: str, session_id: str, kind: str, ext: str) -> str:
    now = utc_now()
    return (
        f"tenant/{organization_id}/exam/{exam_id}/session/{session_id}/"
        f"{now:%Y/%m/%d}/{kind}/{secrets.token_hex(8)}.{ext}"
    )


async def seed_drill() -> dict:
    password = "Drill-" + secrets.token_urlsafe(12)
    storage = get_evidence_storage()
    async with SessionFactory() as db:
        organization, roles = await organization_and_roles(db)
        teacher = await user(
            db,
            organization,
            roles["TEACHER"],
            "drill-teacher@example.edu",
            "Drill Teacher",
            password,
        )
        students = [
            await user(
                db,
                organization,
                roles["STUDENT"],
                "drill-student1@example.edu",
                "Айгерим Студентова",
                password,
            ),
            await user(
                db,
                organization,
                roles["STUDENT"],
                "drill-student2@example.edu",
                "Student Two",
                password,
            ),
        ]
        exam, questions = await exam_with_questions(
            db, organization, teacher, "Drill exam", 3, requires_identity_check=True
        )
        now = utc_now()
        result: dict = {"mode": "drill", "exam_id": exam.id, "sessions": [], "objects": []}
        for index, student in enumerate(students):
            assignment = ExamAssignment(
                organization_id=organization.id,
                exam_id=exam.id,
                student_id=student.id,
                assigned_by=teacher.id,
            )
            db.add(assignment)
            await db.flush()
            session = ExamSession(
                organization_id=organization.id,
                exam_id=exam.id,
                assignment_id=assignment.id,
                student_id=student.id,
                attempt_number=1,
                status=SessionStatus.COMPLETED if index == 0 else SessionStatus.IN_PROGRESS,
                started_at=now - timedelta(minutes=10),
                server_deadline=now + timedelta(minutes=50),
                submitted_at=now if index == 0 else None,
                last_heartbeat_at=now,
            )
            db.add(session)
            await db.flush()
            result["sessions"].append(session.id)
            answered = questions if index == 0 else questions[:1]
            for position, question in enumerate(answered):
                value = str(position)
                db.add(
                    StudentAnswer(
                        session_id=session.id, question_id=question.id, value_json=value, version=1
                    )
                )
                db.add(
                    AnswerRevision(
                        session_id=session.id,
                        question_id=question.id,
                        version=1,
                        value_json=value,
                        idempotency_key=f"drill-{session.id[:8]}-{position}",
                    )
                )
            for sequence, event_type in enumerate(
                ("TAB_HIDDEN", "WINDOW_BLUR", "PHONE_DETECTED"), 1
            ):
                db.add(
                    ProctoringEvent(
                        organization_id=organization.id,
                        session_id=session.id,
                        sequence_number=sequence,
                        event_type=event_type,
                        source="browser",
                        started_at=now,
                        severity="high" if event_type == "PHONE_DETECTED" else "low",
                        payload_json={},
                    )
                )
            # Identity photo (biometric data) and, for the submitted session, an evidence clip.
            photo = b"\xff\xd8\xff\xe0" + os.urandom(48 * 1024) + b"\xff\xd9"
            key = object_key(organization.id, exam.id, session.id, "identity", "jpg")
            storage.put(key, io.BytesIO(photo), len(photo), "image/jpeg")
            db.add(
                IdentityCheck(
                    organization_id=organization.id,
                    session_id=session.id,
                    user_id=student.id,
                    method="PHOTO",
                    object_key=key,
                    media_type="image/jpeg",
                    sha256=hashlib.sha256(photo).hexdigest(),
                    size_bytes=len(photo),
                    expires_at=now + timedelta(days=30),
                )
            )
            result["objects"].append({"key": key, "sha256": hashlib.sha256(photo).hexdigest()})
            if index == 0:
                clip = b"\x1a\x45\xdf\xa3" + os.urandom(256 * 1024)
                key = object_key(organization.id, exam.id, session.id, "evidence", "webm")
                storage.put(key, io.BytesIO(clip), len(clip), "video/webm")
                db.add(
                    EvidenceArtifact(
                        organization_id=organization.id,
                        session_id=session.id,
                        idempotency_key=f"drill-evidence-{session.id[:8]}",
                        object_key=key,
                        status="AVAILABLE",
                        media_type="video/webm",
                        codec="VP9",
                        sha256=hashlib.sha256(clip).hexdigest(),
                        size_bytes=len(clip),
                        duration_ms=14000,
                        started_at=now - timedelta(seconds=14),
                        ended_at=now,
                        trigger_event_ids=["3"],
                        uploaded_at=now,
                        expires_at=now + timedelta(days=30),
                    )
                )
                result["objects"].append({"key": key, "sha256": hashlib.sha256(clip).hexdigest()})
        await db.commit()
        return result


def main() -> None:
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    if mode in ("load", "load-hybrid"):
        count = int(sys.argv[2]) if len(sys.argv) > 2 else 20
        print(json.dumps(asyncio.run(seed_load(count, hybrid=mode == "load-hybrid"))))
    elif mode == "drill":
        print(json.dumps(asyncio.run(seed_drill())))
    else:
        raise SystemExit("usage: python - load N | load-hybrid N | drill  (see the module docstring)")


if __name__ == "__main__":
    main()

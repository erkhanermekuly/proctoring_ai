"""PUT /sessions/{id}/answers/{question_id}/file и ответ IMAGE_FILE (F2b)."""

import asyncio
import hashlib
from urllib.parse import quote

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.config import get_settings
from app.models import AuditLog, MediaFile
from tests.conftest import FakeStorage, bearer
from tests.helpers_delivery import autosave, running_exam

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
PDF = b"%PDF-1.7\n" + b"x" * 32
WEBP = b"RIFF\x24\x00\x00\x00WEBPVP8 " + b"\x00" * 20


@pytest.fixture
def exam(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> dict:
    return running_exam(client, teacher_tokens, student_tokens, ["IMAGE_FILE", "ESSAY"])


def upload(
    client: TestClient,
    tokens: dict[str, str],
    session_id: str,
    question_id: str,
    body: bytes,
    *,
    media_type: str = "image/png",
    filename: str = "drawing.png",
    sha256: str | None = None,
):  # noqa: ANN201
    headers = {
        **bearer(tokens),
        "Content-Type": media_type,
        "X-Filename": quote(filename),
        "X-Content-Sha256": sha256 if sha256 is not None else hashlib.sha256(body).hexdigest(),
    }
    return client.put(
        f"/api/v1/sessions/{session_id}/answers/{question_id}/file", headers=headers, content=body
    )


def test_upload_stores_file_and_answer_references_it(
    client: TestClient,
    student_tokens: dict[str, str],
    exam: dict,
    storage: FakeStorage,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    session_id = exam["session_id"]
    question_id = exam["questions"]["IMAGE_FILE"]["id"]
    uploaded = upload(
        client, student_tokens, session_id, question_id, PNG, filename="рисунок 1.png"
    )
    assert uploaded.status_code == 201, uploaded.text
    value = uploaded.json()
    assert value == {
        "file_id": value["file_id"],
        "name": "рисунок 1.png",
        "size": len(PNG),
        "type": "image/png",
        "sha256": hashlib.sha256(PNG).hexdigest(),
    }
    keys = [key for key in storage.objects if key.endswith(f"{value['file_id']}.png")]
    assert len(keys) == 1
    assert keys[0].startswith(f"tenant/org-a/exam/{exam['exam_id']}/session/{session_id}/")
    assert f"/answers/{question_id}/" in keys[0]
    assert storage.objects[keys[0]] == PNG

    async def stored() -> tuple[MediaFile | None, str | None]:
        async with session_factory() as db:
            media = await db.get(MediaFile, value["file_id"])
            action = await db.scalar(
                select(AuditLog.action).where(
                    AuditLog.object_id == session_id,
                    AuditLog.action == "session.answer_file_uploaded",
                )
            )
            return media, action

    media, action = asyncio.run(stored())
    assert media is not None and media.kind == "ANSWER_FILE"
    assert (media.session_id, media.question_id) == (session_id, question_id)
    assert action == "session.answer_file_uploaded"

    saved = autosave(client, student_tokens, session_id, question_id, value, key="file-0001")
    assert saved.status_code == 200, saved.text
    assert saved.json()["value"] == value

    replay = upload(client, student_tokens, session_id, question_id, PNG, filename="copy.png")
    assert replay.status_code == 200
    assert replay.json() == value


@pytest.mark.parametrize(
    ("body", "media_type", "code", "status"),
    [
        (b"GIF89a....", "image/gif", "ANSWER_FILE_TYPE_UNSUPPORTED", 415),
        (b"not a png at all", "image/png", "ANSWER_FILE_SIGNATURE_MISMATCH", 422),
        (PNG, "application/pdf", "ANSWER_FILE_SIGNATURE_MISMATCH", 422),
        (b"RIFF\x00\x00\x00\x00AVI LIST", "image/webp", "ANSWER_FILE_SIGNATURE_MISMATCH", 422),
    ],
)
def test_upload_checks_type_and_signature(
    client: TestClient,
    student_tokens: dict[str, str],
    exam: dict,
    body: bytes,
    media_type: str,
    code: str,
    status: int,
) -> None:
    response = upload(
        client,
        student_tokens,
        exam["session_id"],
        exam["questions"]["IMAGE_FILE"]["id"],
        body,
        media_type=media_type,
    )
    assert response.status_code == status, response.text
    assert response.json()["detail"]["code"] == code


def test_pdf_and_webp_are_accepted(
    client: TestClient, student_tokens: dict[str, str], exam: dict
) -> None:
    question_id = exam["questions"]["IMAGE_FILE"]["id"]
    for body, media_type in ((PDF, "application/pdf"), (WEBP, "image/webp")):
        response = upload(
            client, student_tokens, exam["session_id"], question_id, body, media_type=media_type
        )
        assert response.status_code == 201, response.text
        assert response.json()["type"] == media_type


def test_upload_integrity_and_size_limits(
    client: TestClient,
    student_tokens: dict[str, str],
    exam: dict,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session_id, question_id = exam["session_id"], exam["questions"]["IMAGE_FILE"]["id"]
    wrong_hash = upload(client, student_tokens, session_id, question_id, PNG, sha256="a" * 64)
    assert wrong_hash.status_code == 422
    assert wrong_hash.json()["detail"]["code"] == "ANSWER_FILE_INTEGRITY"
    monkeypatch.setattr(get_settings(), "answer_file_max_bytes", 16)
    too_big = upload(client, student_tokens, session_id, question_id, PNG)
    assert too_big.status_code == 413
    assert too_big.json()["detail"] == {
        "code": "ANSWER_FILE_TOO_LARGE",
        "message": "Answer file exceeds the size limit",
        "max_bytes": 16,
    }


def test_upload_rules_for_question_type_and_session_state(
    client: TestClient, student_tokens: dict[str, str], exam: dict
) -> None:
    session_id = exam["session_id"]
    essay = upload(client, student_tokens, session_id, exam["questions"]["ESSAY"]["id"], PNG)
    assert essay.status_code == 422
    assert essay.json()["detail"]["reason"] == "not_a_file_question"
    unknown = upload(client, student_tokens, session_id, "unknown-question", PNG)
    assert unknown.json()["detail"]["code"] == "QUESTION_NOT_IN_SESSION"
    client.post(f"/api/v1/sessions/{session_id}/submit", headers=bearer(student_tokens))
    closed = upload(client, student_tokens, session_id, exam["questions"]["IMAGE_FILE"]["id"], PNG)
    assert closed.status_code == 409
    assert closed.json()["detail"]["code"] == "SESSION_NOT_WRITABLE"


def test_file_value_must_reference_this_session_and_question(
    client: TestClient, student_tokens: dict[str, str], exam: dict
) -> None:
    session_id, question_id = exam["session_id"], exam["questions"]["IMAGE_FILE"]["id"]
    value = upload(client, student_tokens, session_id, question_id, PNG).json()
    forged = autosave(
        client,
        student_tokens,
        session_id,
        question_id,
        {**value, "file_id": "00000000-0000-0000-0000-000000000000"},
        key="forged-0001",
    )
    assert forged.status_code == 422
    assert forged.json()["detail"]["reason"] == "unknown_file"
    renamed = autosave(
        client, student_tokens, session_id, question_id, {**value, "size": 1}, key="forged-0002"
    )
    assert renamed.json()["detail"]["reason"] == "file_metadata_mismatch"


def test_other_student_cannot_upload_into_the_session(client: TestClient, exam: dict) -> None:
    from tests.conftest import login

    other = login(client, "student-a2@example.edu")
    response = upload(client, other, exam["session_id"], exam["questions"]["IMAGE_FILE"]["id"], PNG)
    assert response.status_code == 404

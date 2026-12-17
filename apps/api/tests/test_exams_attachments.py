"""Вложения вопросов: загрузка телом запроса с проверкой размера, SHA-256 и сигнатуры."""

import hashlib
from urllib.parse import quote

from fastapi.testclient import TestClient

from tests.conftest import FakeStorage, bearer
from tests.helpers_exams import PNG_BYTES, make_bank, make_exam, make_question


def upload(
    client: TestClient,
    tokens: dict[str, str],
    question_id: str,
    body: bytes = PNG_BYTES,
    *,
    media_type: str = "image/png",
    filename: str = "схема 1.png",
    sha: str | None = None,
):  # noqa: ANN201
    return client.post(
        f"/api/v1/questions/{question_id}/attachments",
        headers={
            **bearer(tokens),
            "Content-Type": media_type,
            "X-Filename": quote(filename),
            "X-Content-Sha256": sha or hashlib.sha256(body).hexdigest(),
        },
        content=body,
    )


def test_attachment_upload_preview_and_delete(
    client: TestClient, teacher_tokens: dict[str, str], storage: FakeStorage
) -> None:
    bank_id = make_bank(client, teacher_tokens)
    question = make_question(client, teacher_tokens, bank_id, "SHORT_TEXT")
    created = upload(client, teacher_tokens, question["id"])
    assert created.status_code == 201, created.text
    attachment = created.json()
    assert attachment["filename"] == "схема 1.png"
    assert attachment["media_type"] == "image/png"
    assert attachment["size_bytes"] == len(PNG_BYTES)
    [key] = [key for key in storage.objects if attachment["id"] in key]
    assert key.startswith("tenant/org-a/question/") and key.endswith(".png")

    view = client.get(f"/api/v1/questions/{question['id']}", headers=bearer(teacher_tokens))
    [listed] = view.json()["attachments"]
    assert listed["id"] == attachment["id"]
    image = client.get(listed["url"])
    assert image.status_code == 200
    assert image.content == PNG_BYTES
    assert image.headers["content-type"] == "image/png"

    copy = client.post(
        f"/api/v1/questions/{question['id']}/duplicate", headers=bearer(teacher_tokens)
    )
    assert copy.status_code == 201, copy.text
    [copied] = copy.json()["attachments"]
    assert copied["id"] != attachment["id"]
    assert client.get(copied["url"]).content == PNG_BYTES

    removed = client.delete(
        f"/api/v1/questions/{question['id']}/attachments/{attachment['id']}",
        headers=bearer(teacher_tokens),
    )
    assert removed.status_code == 204
    assert key in storage.removed
    after = client.get(f"/api/v1/questions/{question['id']}", headers=bearer(teacher_tokens))
    assert after.json()["attachments"] == []
    again = client.delete(
        f"/api/v1/questions/{question['id']}/attachments/{attachment['id']}",
        headers=bearer(teacher_tokens),
    )
    assert again.status_code == 404


def test_attachment_uploads_are_validated(
    client: TestClient,
    teacher_tokens: dict[str, str],
    other_teacher_tokens: dict[str, str],
    storage: FakeStorage,
) -> None:
    bank_id = make_bank(client, teacher_tokens)
    question_id = make_question(client, teacher_tokens, bank_id, "ESSAY")["id"]
    svg = b"<svg xmlns='http://www.w3.org/2000/svg'></svg>"
    cases = [
        (
            upload(client, teacher_tokens, question_id, svg, media_type="image/svg+xml"),
            415,
            "ATTACHMENT_TYPE_UNSUPPORTED",
        ),
        (
            upload(client, teacher_tokens, question_id, b"GIF89a-not-a-png" + b"0" * 20),
            415,
            "ATTACHMENT_TYPE_MISMATCH",
        ),
        (upload(client, teacher_tokens, question_id, sha="0" * 64), 422, "ATTACHMENT_INTEGRITY"),
        (upload(client, teacher_tokens, question_id, sha="bad"), 422, "ATTACHMENT_INTEGRITY"),
    ]
    for response, status_code, code in cases:
        assert response.status_code == status_code, response.text
        assert response.json()["detail"]["code"] == code
    too_large = b"\x89PNG\r\n\x1a\n" + b"0" * (5 * 1024 * 1024)
    response = upload(client, teacher_tokens, question_id, too_large)
    assert response.status_code == 413
    assert response.json()["detail"]["code"] == "ATTACHMENT_TOO_LARGE"
    foreign = upload(client, other_teacher_tokens, question_id)
    assert foreign.status_code == 404
    assert storage.objects == {}


def test_attachments_of_questions_in_published_exams_are_locked(
    client: TestClient, teacher_tokens: dict[str, str]
) -> None:
    bank_id = make_bank(client, teacher_tokens)
    question_id = make_question(client, teacher_tokens, bank_id, "SHORT_TEXT")["id"]
    attachment = upload(client, teacher_tokens, question_id).json()
    make_exam(client, teacher_tokens, [question_id])
    blocked = upload(client, teacher_tokens, question_id)
    assert blocked.status_code == 409
    assert blocked.json()["detail"]["code"] == "QUESTION_IN_USE"
    removal = client.delete(
        f"/api/v1/questions/{question_id}/attachments/{attachment['id']}",
        headers=bearer(teacher_tokens),
    )
    assert removal.status_code == 409

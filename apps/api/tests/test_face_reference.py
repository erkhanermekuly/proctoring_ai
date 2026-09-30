"""Эталон лица при первом входе и сравнение с ним перед экзаменом (ТЗ §12)."""

import hashlib
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

import app.dependencies as dependencies
from app.broker import MemoryBroker, student_channel
from app.face_engine import (
    MODEL_SHA256,
    OpenCvFaceEngine,
    cosine_similarity,
    default_model_dir,
    get_face_engine,
    open_embedding,
)
from app.main import app
from app.models import FaceReference, User
from tests.conftest import FakeStorage, bearer, login
from tests.helpers_proctoring import add_staff, run, running_session

CONSENT = {"X-Face-Consent": "1.0"}
REPO_ROOT = Path(__file__).resolve().parents[3]


def photo(marker: str = "") -> bytes:
    return b"\xff\xd8\xff\xe0" + marker.encode() + b"\x00" * 64 + b"\xff\xd9"


def put_photo(client: TestClient, tokens: dict[str, str], url: str, image: bytes, **headers: str):  # noqa: ANN201
    return client.put(
        url,
        headers={
            **bearer(tokens),
            "Content-Type": "image/jpeg",
            "X-Content-Sha256": hashlib.sha256(image).hexdigest(),
            **headers,
        },
        content=image,
    )


def enroll(client: TestClient, tokens: dict[str, str], person: str):  # noqa: ANN201
    return put_photo(
        client, tokens, "/api/v1/account/face-reference", photo(f"PERSON:{person}"), **CONSENT
    )


def capture(client: TestClient, tokens: dict[str, str], session_id: str, image: bytes):  # noqa: ANN201
    return put_photo(client, tokens, f"/api/v1/sessions/{session_id}/identity-check", image)


@pytest.fixture
def face_enforced(monkeypatch: pytest.MonkeyPatch) -> None:
    """Эталон обязателен для студентов (как в production)."""
    monkeypatch.setattr(dependencies, "face_required_role_codes", lambda: frozenset({"STUDENT"}))


def test_first_login_requires_reference_photo(
    client: TestClient,
    face_enforced: None,
    storage: FakeStorage,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    tokens = login(client, "student-a@example.edu")
    assert tokens["setup_required"] == "FACE_ENROLLMENT_REQUIRED"
    blocked = client.get("/api/v1/me/assignments", headers=bearer(tokens))
    assert blocked.status_code == 403
    assert blocked.json()["detail"]["code"] == "FACE_ENROLLMENT_REQUIRED"
    status = client.get("/api/v1/account/face-reference", headers=bearer(tokens)).json()
    assert status == {
        "enrolled": False,
        "required": True,
        "enrolled_at": None,
        "consent_version": "1.0",
    }

    no_consent = put_photo(client, tokens, "/api/v1/account/face-reference", photo("PERSON:alice"))
    assert no_consent.status_code == 422
    assert no_consent.json()["detail"]["code"] == "FACE_CONSENT_REQUIRED"
    no_face = put_photo(client, tokens, "/api/v1/account/face-reference", photo(), **CONSENT)
    assert no_face.status_code == 422 and no_face.json()["detail"]["code"] == "FACE_NOT_FOUND"
    crowd = put_photo(client, tokens, "/api/v1/account/face-reference", photo("MULTI"), **CONSENT)
    assert crowd.status_code == 422 and crowd.json()["detail"]["code"] == "FACE_MULTIPLE"
    assert storage.objects == {}

    enrolled = enroll(client, tokens, "alice")
    assert enrolled.status_code == 200, enrolled.text
    assert enrolled.json()["enrolled"] is True
    [key] = storage.objects
    assert key.startswith("tenant/org-a/users/student-a/face-reference/")
    # Заменить эталон сам студент не может: иначе сверку можно обойти.
    again = enroll(client, tokens, "mallory")
    assert again.status_code == 409 and again.json()["detail"]["code"] == "FACE_ALREADY_ENROLLED"

    me = client.get("/api/v1/auth/me", headers=bearer(tokens)).json()
    assert me["face_enrolled"] is True and me["face_required"] is True
    assert client.get("/api/v1/me/assignments", headers=bearer(tokens)).status_code == 200
    relogin = login(client, "student-a@example.edu")
    assert relogin["setup_required"] is None

    async def stored() -> tuple[str | None, str, object]:
        async with session_factory() as db:
            reference = await db.scalar(select(FaceReference))
            user = await db.get(User, "student-a")
            return reference.embedding_encrypted, reference.status, user.face_enrolled_at

    sealed, status_value, enrolled_at = run(stored())
    assert status_value == "ACTIVE" and enrolled_at is not None
    # Шаблон хранится только зашифрованным.
    assert sealed is not None and "PERSON" not in sealed
    assert open_embedding(sealed) is not None

    # Роли без требования (преподаватель) эталон не снимают.
    teacher = login(client, "teacher-a@example.edu")
    assert teacher["setup_required"] is None
    forbidden = enroll(client, teacher, "bob")
    assert forbidden.status_code == 403


def test_enrollment_needs_face_engine(client: TestClient, face_enforced: None) -> None:
    app.dependency_overrides[get_face_engine] = lambda: None
    tokens = login(client, "student-a@example.edu")
    unavailable = enroll(client, tokens, "alice")
    assert unavailable.status_code == 503
    assert unavailable.json()["detail"]["code"] == "FACE_ENGINE_UNAVAILABLE"


def test_matching_face_is_verified_automatically(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    proctor_tokens: dict[str, str],
) -> None:
    assert enroll(client, student_tokens, "alice").status_code == 200
    info = running_session(client, teacher_tokens, student_tokens, requires_identity_check=True)
    session_id = info["session_id"]
    add_staff(client, teacher_tokens, info["exam_id"], "proctor-a", "PROCTOR")

    no_face = capture(client, student_tokens, session_id, photo())
    assert no_face.status_code == 422 and no_face.json()["detail"]["code"] == "FACE_NOT_FOUND"
    matched = capture(client, student_tokens, session_id, photo("PERSON:alice"))
    assert matched.status_code == 200, matched.text
    assert matched.json()["status"] == "READY"
    assert matched.json()["identity_decision"] == "MATCH"

    [check] = client.get(
        f"/api/v1/sessions/{session_id}/identity-checks", headers=bearer(proctor_tokens)
    ).json()
    assert check["status"] == "VERIFIED" and check["reviewed_by"] is None
    face_match = check["details"]["face_match"]
    assert face_match["decision"] == "MATCH"
    assert face_match["similarity"] == 1.0 and face_match["threshold"] == 0.363

    # Решение ИИ проверяющий может пересмотреть: отклонение возвращает к съёмке.
    overturned = client.post(
        f"/api/v1/sessions/{session_id}/identity-checks/{check['id']}/review",
        headers=bearer(proctor_tokens),
        json={"decision": "REJECTED", "rationale": "На снимке другой человек"},
    )
    assert overturned.status_code == 200, overturned.text
    status = client.get(
        f"/api/v1/me/sessions/{session_id}/identity-status", headers=bearer(student_tokens)
    ).json()
    assert status["status"] == "REJECTED" and status["session_status"] == "IDENTITY_CHECK"
    # Решение человека повторно не пересматривается.
    again = client.post(
        f"/api/v1/sessions/{session_id}/identity-checks/{check['id']}/review",
        headers=bearer(proctor_tokens),
        json={"decision": "VERIFIED", "rationale": "Передумал"},
    )
    assert again.status_code == 409


def test_mismatch_blocks_start_until_reviewer_verifies(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    proctor_tokens: dict[str, str],
    broker: MemoryBroker,
) -> None:
    assert enroll(client, student_tokens, "alice").status_code == 200
    info = running_session(client, teacher_tokens, student_tokens, requires_identity_check=True)
    session_id = info["session_id"]
    add_staff(client, teacher_tokens, info["exam_id"], "proctor-a", "PROCTOR")

    mismatch = capture(client, student_tokens, session_id, photo("PERSON:mallory"))
    assert mismatch.status_code == 200, mismatch.text
    assert mismatch.json()["status"] == "IDENTITY_CHECK"
    assert mismatch.json()["identity_decision"] == "MISMATCH"
    blocked = client.post(f"/api/v1/sessions/{session_id}/start", headers=bearer(student_tokens))
    assert blocked.status_code == 409
    status = client.get(
        f"/api/v1/me/sessions/{session_id}/identity-status", headers=bearer(student_tokens)
    ).json()
    assert status["status"] == "CAPTURED" and status["decision"] == "MISMATCH"
    # Пересъёмка разрешена: студент может сняться ещё раз при лучшем освещении.
    retry = capture(client, student_tokens, session_id, photo("PERSON:mallory"))
    assert retry.json()["identity_decision"] == "MISMATCH"

    # Проверяющий сравнивает снимок с эталоном и подтверждает личность вручную.
    reference = client.post(
        f"/api/v1/sessions/{session_id}/identity-reference/download-url",
        headers=bearer(proctor_tokens),
    )
    assert reference.status_code == 200, reference.text
    assert client.get(reference.json()["url"]).content == photo("PERSON:alice")
    teacher_view = client.post(
        f"/api/v1/sessions/{session_id}/identity-reference/download-url",
        headers=bearer(teacher_tokens),
    )
    assert teacher_view.status_code == 403
    checks = client.get(
        f"/api/v1/sessions/{session_id}/identity-checks", headers=bearer(proctor_tokens)
    ).json()
    assert [item["details"]["face_match"]["decision"] for item in checks] == [
        "MISMATCH",
        "MISMATCH",
    ]
    verified = client.post(
        f"/api/v1/sessions/{session_id}/identity-checks/{checks[-1]['id']}/review",
        headers=bearer(proctor_tokens),
        json={"decision": "VERIFIED", "rationale": "Сверено с документом"},
    )
    assert verified.status_code == 200, verified.text
    statuses = [
        message["payload"]["status"]
        for channel, message in broker.published
        if channel == student_channel(session_id) and message["type"] == "session.status"
    ]
    assert statuses[-1] == "READY"
    started = client.post(f"/api/v1/sessions/{session_id}/start", headers=bearer(student_tokens))
    assert started.status_code == 200 and started.json()["status"] == "IN_PROGRESS"


def test_without_reference_a_person_decides(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    face_engine,  # noqa: ANN001
) -> None:
    info = running_session(client, teacher_tokens, student_tokens, requires_identity_check=True)
    captured = capture(client, student_tokens, info["session_id"], photo("PERSON:alice"))
    assert captured.status_code == 200
    assert captured.json()["status"] == "READY"
    assert captured.json()["identity_decision"] == "MANUAL_REVIEW"
    assert face_engine.calls == 0


def test_admin_resets_reference(
    client: TestClient,
    face_enforced: None,
    admin_tokens: dict[str, str],
    teacher_tokens: dict[str, str],
    storage: FakeStorage,
) -> None:
    tokens = login(client, "student-a@example.edu")
    assert enroll(client, tokens, "alice").status_code == 200
    [key] = storage.objects
    url = "/api/v1/admin/users/student-a/face-reset"
    assert client.post(url, headers=bearer(teacher_tokens)).status_code == 403
    reset = client.post(url, headers=bearer(admin_tokens))
    assert reset.status_code == 200, reset.text
    assert reset.json()["face_enrolled"] is False
    assert key in storage.removed and storage.objects == {}
    blocked = client.get("/api/v1/me/assignments", headers=bearer(tokens))
    assert blocked.json()["detail"]["code"] == "FACE_ENROLLMENT_REQUIRED"
    assert enroll(client, tokens, "alice").status_code == 200


@pytest.mark.skipif(
    not all((default_model_dir() / name).is_file() for name in MODEL_SHA256),
    reason="face models are not present",
)
def test_opencv_engine_on_real_photo() -> None:
    pytest.importorskip("cv2")
    engine = OpenCvFaceEngine(default_model_dir(), score_threshold=0.8, min_size=64, pool=1)
    fixtures = REPO_ROOT / "tests" / "e2e" / "fixtures-data"
    face = engine.analyze((fixtures / "face.jpg").read_bytes())
    assert face.faces == 1 and face.embedding is not None
    import cv2
    import numpy

    frame = cv2.imdecode(
        numpy.frombuffer((fixtures / "face.jpg").read_bytes(), numpy.uint8), cv2.IMREAD_COLOR
    )
    darker = cv2.imencode(".jpg", cv2.convertScaleAbs(frame, alpha=0.7, beta=10))[1].tobytes()
    same = engine.analyze(darker)
    assert same.embedding is not None
    assert cosine_similarity(face.embedding, same.embedding) > 0.8
    assert engine.analyze((fixtures / "empty.png").read_bytes()).problem == "NO_FACE"
    assert engine.analyze(b"not an image").problem == "IMAGE_INVALID"

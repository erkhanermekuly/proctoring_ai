"""GET /policies/effective: действующая политика экзамена для экрана правил (только чтение)."""

from fastapi.testclient import TestClient

from tests.conftest import bearer
from tests.helpers_exams import make_exam


def _policy(client: TestClient, admin_tokens: dict[str, str], **body: object) -> dict:
    created = client.post("/api/v1/policies", headers=bearer(admin_tokens), json=body)
    assert created.status_code == 201, created.text
    return created.json()


def test_without_policies_the_defaults_apply(
    client: TestClient, teacher_tokens: dict[str, str]
) -> None:
    response = client.get("/api/v1/policies/effective", headers=bearer(teacher_tokens))
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["source"] == "DEFAULT"
    assert body["policy"] is None
    assert body["mode"] == "HYBRID" and body["risk_profile"] == "BALANCED"
    assert body["detectors"] == {
        "face": True,
        "objects": True,
        "audio": True,
        "head_pose": True,
        "browser": True,
    }
    assert body["settings"]["offline_action"] == "CONTINUE"


def test_teacher_reads_active_and_exam_policy(
    client: TestClient, admin_tokens: dict[str, str], teacher_tokens: dict[str, str]
) -> None:
    active = _policy(
        client,
        admin_tokens,
        name="Active",
        mode="MANUAL",
        risk_profile="STRICT",
        settings={"offline_action": "PAUSE"},
    )
    assert client.post(
        f"/api/v1/policies/{active['id']}/activate", headers=bearer(admin_tokens)
    ).json()["is_active"]
    chosen = _policy(
        client,
        admin_tokens,
        name="Chosen",
        risk_profile="LOW",
        settings={"detectors": {"audio": False}},
    )

    organization = client.get("/api/v1/policies/effective", headers=bearer(teacher_tokens))
    assert organization.status_code == 200, organization.text
    body = organization.json()
    assert body["source"] == "ACTIVE" and body["policy"]["id"] == active["id"]
    assert body["mode"] == "MANUAL" and body["risk_profile"] == "STRICT"
    # MANUAL: AI-детекторы выключены, контроль браузера остаётся — как в snapshot сессии.
    assert body["detectors"] == {
        "face": False,
        "objects": False,
        "audio": False,
        "head_pose": False,
        "browser": True,
    }
    assert body["settings"]["offline_action"] == "PAUSE"

    plain = make_exam(client, teacher_tokens, [], publish=False)
    follows_active = client.get(
        "/api/v1/policies/effective",
        headers=bearer(teacher_tokens),
        params={"exam_id": plain["id"]},
    ).json()
    assert follows_active["source"] == "ACTIVE" and follows_active["policy"]["id"] == active["id"]

    pinned = make_exam(client, admin_tokens, [], publish=False, policy_id=chosen["id"])
    response = client.get(
        "/api/v1/policies/effective",
        headers=bearer(admin_tokens),
        params={"exam_id": pinned["id"]},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["source"] == "EXAM" and body["policy"]["id"] == chosen["id"]
    assert body["risk_profile"] == "LOW" and body["mode"] == "HYBRID"
    assert body["detectors"]["audio"] is False and body["detectors"]["face"] is True


def test_access_is_limited_to_exam_staff_scope(
    client: TestClient,
    teacher_tokens: dict[str, str],
    other_teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
) -> None:
    exam = make_exam(client, teacher_tokens, [], publish=False)
    student = client.get(
        "/api/v1/policies/effective",
        headers=bearer(student_tokens),
        params={"exam_id": exam["id"]},
    )
    assert student.status_code == 403
    stranger = client.get(
        "/api/v1/policies/effective",
        headers=bearer(other_teacher_tokens),
        params={"exam_id": exam["id"]},
    )
    assert stranger.status_code == 404
    unknown = client.get(
        "/api/v1/policies/effective",
        headers=bearer(teacher_tokens),
        params={"exam_id": "missing"},
    )
    assert unknown.status_code == 404

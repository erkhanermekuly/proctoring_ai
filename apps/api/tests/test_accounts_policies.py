"""Политики прокторинга: проверка настроек по схеме, нормализация, активация."""

from fastapi.testclient import TestClient

from tests.conftest import bearer


def test_policy_settings_are_validated_with_field_details(
    client: TestClient, admin_tokens: dict[str, str]
) -> None:
    invalid = client.post(
        "/api/v1/policies",
        headers=bearer(admin_tokens),
        json={
            "name": "Typo",
            "settings": {
                "offline_terminate_minutes": "15 min",
                "detectors": {"face": True, "gaze": True},
                "retention_days": 0,
            },
        },
    )
    assert invalid.status_code == 422
    detail = invalid.json()["detail"]
    assert detail["code"] == "POLICY_SETTINGS_INVALID"
    fields = {item["field"] for item in detail["fields"]}
    assert {"offline_terminate_minutes", "detectors.gaze", "retention_days"} <= fields


def test_policy_settings_are_stored_normalized(
    client: TestClient, admin_tokens: dict[str, str]
) -> None:
    created = client.post(
        "/api/v1/policies",
        headers=bearer(admin_tokens),
        json={
            "name": "  Итоговая   сессия ",
            "mode": "MANUAL",
            "risk_profile": "LOW",
            "settings": {"offline_action": "TERMINATE", "offline_terminate_minutes": 5},
        },
    )
    assert created.status_code == 201, created.text
    policy = created.json()
    assert policy["name"] == "Итоговая сессия"
    assert policy["settings_json"] == {
        "disable_ai": False,
        "detectors": {
            "face": True,
            "objects": True,
            "audio": True,
            "head_pose": True,
            "browser": True,
        },
        "require_fullscreen": True,
        "allow_copy_paste": False,
        "offline_action": "TERMINATE",
        "offline_terminate_minutes": 5,
        "retention_days": 14,
        "risk_weights": {},
    }
    fetched = client.get(f"/api/v1/policies/{policy['id']}", headers=bearer(admin_tokens))
    assert fetched.status_code == 200 and fetched.json()["version"] == 1
    assert client.get("/api/v1/policies/unknown", headers=bearer(admin_tokens)).status_code == 404


def test_activation_keeps_single_active_policy_and_audits_previous(
    client: TestClient, admin_tokens: dict[str, str]
) -> None:
    first = client.post(
        "/api/v1/policies", headers=bearer(admin_tokens), json={"name": "Policy A"}
    ).json()
    second = client.post(
        "/api/v1/policies", headers=bearer(admin_tokens), json={"name": "Policy B"}
    ).json()
    assert client.post(
        f"/api/v1/policies/{first['id']}/activate", headers=bearer(admin_tokens)
    ).json()["is_active"]
    activated = client.post(
        f"/api/v1/policies/{second['id']}/activate", headers=bearer(admin_tokens)
    )
    assert activated.status_code == 200
    policies = client.get("/api/v1/policies", headers=bearer(admin_tokens)).json()
    assert [item["id"] for item in policies if item["is_active"]] == [second["id"]]
    logs = client.get(
        "/api/v1/admin/audit-logs",
        headers=bearer(admin_tokens),
        params={"action": "policy.activated", "object_id": second["id"]},
    ).json()
    assert logs[0]["old_values"]["policy_id"] == first["id"]
    # Повторная активация уже активной политики безопасна.
    again = client.post(f"/api/v1/policies/{second['id']}/activate", headers=bearer(admin_tokens))
    assert again.status_code == 200 and again.json()["is_active"] is True


def test_deactivation_returns_to_defaults(client: TestClient, admin_tokens: dict[str, str]) -> None:
    policy = client.post(
        "/api/v1/policies", headers=bearer(admin_tokens), json={"name": "Temporary"}
    ).json()
    client.post(f"/api/v1/policies/{policy['id']}/activate", headers=bearer(admin_tokens))
    deactivated = client.post(
        f"/api/v1/policies/{policy['id']}/deactivate", headers=bearer(admin_tokens)
    )
    assert deactivated.status_code == 200 and deactivated.json()["is_active"] is False
    policies = client.get("/api/v1/policies", headers=bearer(admin_tokens)).json()
    assert not any(item["is_active"] for item in policies)
    missing = client.post("/api/v1/policies/unknown/deactivate", headers=bearer(admin_tokens))
    assert missing.status_code == 404

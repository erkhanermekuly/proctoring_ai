import pytest
from fastapi.testclient import TestClient

from app.integration_secrets import decrypt_secret, encrypt_secret
from app.integrations_api import mask_sensitive
from app.schemas import validate_public_endpoint
from tests.conftest import bearer


def test_config_secrets_are_masked_in_responses(
    client: TestClient, admin_tokens: dict[str, str]
) -> None:
    created = client.post(
        "/api/v1/integrations",
        headers=bearer(admin_tokens),
        json={
            "provider": "OIDC",
            "name": "Campus SSO",
            "endpoint": "https://sso.example.edu/realms/campus",
            "config": {
                "client_id": "proctoring",
                "client_secret": "super-secret-value",
                "nested": {"bind_password": "ldap-pass", "base_dn": "dc=example"},
            },
            "secret": "integration-secret",
        },
    )
    assert created.status_code == 201, created.text
    assert "super-secret-value" not in created.text
    assert "ldap-pass" not in created.text
    assert created.json()["config"]["client_secret"] == "***"
    assert created.json()["config"]["client_id"] == "proctoring"
    assert created.json()["config"]["nested"]["base_dn"] == "dc=example"
    listed = client.get("/api/v1/integrations", headers=bearer(admin_tokens))
    assert "super-secret-value" not in listed.text
    assert listed.json()[0]["has_secret"] is True


@pytest.mark.parametrize(
    "endpoint",
    [
        "https://169.254.169.254/latest/meta-data",
        "https://metadata.google.internal/computeMetadata/v1",
        "https://100.100.100.200/latest",
        "https://127.0.0.1:8443/",
        "https://[::1]/api",
        "https://[::ffff:127.0.0.1]/api",
        "https://0.0.0.0/api",
        "https://0x7f.0.0.1/api",
        "https://2130706433/api",
        "https://mysql:3306",
        "https://localhost/api",
        "https://api.localhost/",
        "http://platonus.example.edu/api",
        "https://user:pass@platonus.example.edu/api",
        "https://@platonus.example.edu/api",
    ],
)
def test_internal_or_insecure_endpoints_are_rejected(
    client: TestClient, admin_tokens: dict[str, str], endpoint: str
) -> None:
    response = client.post(
        "/api/v1/integrations",
        headers=bearer(admin_tokens),
        json={"provider": "PLATONUS", "name": "Bad", "endpoint": endpoint},
    )
    assert response.status_code == 422, endpoint


@pytest.mark.parametrize(
    ("provider", "endpoint"),
    [
        ("PLATONUS", "https://10.0.0.5/api"),
        ("PLATONUS", "https://platonus.university.local/api"),
        ("LDAP", "ldaps://dc01.campus.corp:636"),
        ("OIDC", "https://sso.internal/realms/campus"),
    ],
)
def test_on_premise_private_endpoints_are_allowed_by_default(
    client: TestClient, admin_tokens: dict[str, str], provider: str, endpoint: str
) -> None:
    response = client.post(
        "/api/v1/integrations",
        headers=bearer(admin_tokens),
        json={"provider": provider, "name": f"On-prem {provider}", "endpoint": endpoint},
    )
    assert response.status_code == 201, response.text


@pytest.mark.parametrize(
    "endpoint",
    ["https://10.0.0.5/api", "https://192.168.1.10/api", "https://platonus.university.local/"],
)
def test_private_endpoints_are_rejected_when_disabled(endpoint: str) -> None:
    with pytest.raises(ValueError):
        validate_public_endpoint(endpoint, allowed_schemes={"https"}, allow_private=False)
    assert validate_public_endpoint(
        "https://platonus.example.edu/api", allowed_schemes={"https"}, allow_private=False
    )


def test_mask_sensitive_recurses_into_lists() -> None:
    masked = mask_sensitive(
        {"servers": [{"host": "dc01", "bind_password": "p"}, ["x", {"api_key": "k"}]]}
    )
    assert masked == {
        "servers": [{"host": "dc01", "bind_password": "***"}, ["x", {"api_key": "***"}]]
    }


def test_platonus_sync_is_idempotent_and_batches_lookups(
    client: TestClient, admin_tokens: dict[str, str]
) -> None:
    connection = client.post(
        "/api/v1/integrations",
        headers=bearer(admin_tokens),
        json={
            "provider": "PLATONUS",
            "name": "Основной Platonus",
            "endpoint": "https://platonus.example.edu/api",
            "config": {"tenant": "demo"},
            "secret": "integration-secret",
        },
    )
    assert connection.status_code == 201
    duplicate_name = client.post(
        "/api/v1/integrations",
        headers=bearer(admin_tokens),
        json={
            "provider": "PLATONUS",
            "name": "Основной Platonus",
            "endpoint": "https://platonus.example.edu/api",
        },
    )
    assert duplicate_name.status_code == 409
    entities = [
        {"entity_type": "STUDENT", "external_id": f"s-{i}", "payload": {"n": i}} for i in range(50)
    ]
    payload = {
        "connection_id": connection.json()["id"],
        "idempotency_key": "platonus-sync-0001",
        "entities": entities,
    }
    synced = client.post(
        "/api/v1/integrations/platonus/sync", headers=bearer(admin_tokens), json=payload
    )
    assert synced.status_code == 200, synced.text
    assert synced.json()["created"] == 50
    replay = client.post(
        "/api/v1/integrations/platonus/sync", headers=bearer(admin_tokens), json=payload
    )
    assert replay.json()["job_id"] == synced.json()["job_id"]
    changed = client.post(
        "/api/v1/integrations/platonus/sync",
        headers=bearer(admin_tokens),
        json={
            **payload,
            "idempotency_key": "platonus-sync-0002",
            "entities": entities[:10] + [{**entities[10], "payload": {"n": "changed"}}],
        },
    )
    assert changed.json() == {
        "job_id": changed.json()["job_id"],
        "status": "COMPLETED",
        "created": 0,
        "updated": 1,
        "unchanged": 10,
    }
    jobs = client.get(
        f"/api/v1/integrations/{connection.json()['id']}/sync-jobs", headers=bearer(admin_tokens)
    )
    assert jobs.status_code == 200
    assert [job["counts"]["created"] for job in jobs.json()] == [0, 50]


def test_secret_cipher_roundtrip() -> None:
    token = encrypt_secret("value")
    assert token and token != "value"
    assert decrypt_secret(token) == "value"
    assert decrypt_secret("not-a-token") is None

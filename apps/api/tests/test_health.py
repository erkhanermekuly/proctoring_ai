from fastapi.testclient import TestClient

from app.evidence_storage import get_evidence_storage
from app.main import app

client = TestClient(app)


class UnreachableStorage:
    """Хранилище, у которого проба доступности падает (MinIO недоступен)."""

    def ping(self) -> bool:
        raise ConnectionError("minio is down")


def test_health_is_versioned_and_uses_utc_timestamp() -> None:
    response = client.get("/api/v1/health")

    assert response.status_code == 200
    payload = response.json()
    assert payload["status"] == "ok"
    assert payload["version"] == "0.1.0"
    assert payload["timestamp"].endswith("Z")


def test_correlation_id_is_generated() -> None:
    response = client.get("/api/v1/health")
    assert response.headers["x-correlation-id"]


def test_correlation_id_is_propagated() -> None:
    response = client.get("/api/v1/health", headers={"x-correlation-id": "test-trace"})
    assert response.headers["x-correlation-id"] == "test-trace"


def test_invalid_correlation_id_is_replaced() -> None:
    response = client.get("/api/v1/health", headers={"x-correlation-id": "bad value;<script>"})
    assert response.headers["x-correlation-id"] != "bad value;<script>"
    assert len(response.headers["x-correlation-id"]) == 36


def test_readiness_reports_unavailable_dependencies_without_crashing() -> None:
    # Проба MinIO не должна ходить в чужой MinIO на localhost:9000 — подменяем хранилище.
    app.dependency_overrides[get_evidence_storage] = UnreachableStorage
    try:
        response = client.get("/api/v1/ready")
    finally:
        app.dependency_overrides.pop(get_evidence_storage, None)
    assert response.status_code == 503
    body = response.json()
    assert body["status"] == "not_ready"
    assert set(body["dependencies"]) == {"mysql", "redis", "minio"}
    assert body["dependencies"]["minio"] == {"status": "error", "detail": "unavailable"}
    assert body["timestamp"].endswith("Z")
    assert response.headers["x-correlation-id"]

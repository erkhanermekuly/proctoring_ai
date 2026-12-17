"""Эксплуатация: correlation id, JSON-логи без PII, JSON 500, метрики на внутреннем порту."""

import asyncio
import json
import logging
import sys
import time
import urllib.request
from pathlib import Path

import pytest
from fastapi import FastAPI, WebSocket
from fastapi.testclient import TestClient
from prometheus_client import generate_latest

from app import metrics
from app.logging_config import JsonFormatter, correlation_id_var
from app.main import app
from app.middleware import CorrelationIdMiddleware, route_template
from app.observability import (
    DatabasePoolCollector,
    HeartbeatFileCollector,
    setup_observability,
    start_metrics_server,
)
from app.observability import (
    main as observability_main,
)


def _metric_value(name: str, labels: dict[str, str]) -> float:
    from prometheus_client import REGISTRY

    value = REGISTRY.get_sample_value(name, labels)
    return 0.0 if value is None else value


def _access_records(caplog: pytest.LogCaptureFixture) -> list[logging.LogRecord]:
    return [record for record in caplog.records if record.name == "app.access"]


def test_access_log_has_route_template_and_no_query_string(
    client: TestClient, admin_tokens: dict[str, str], caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.INFO, logger="app.access")
    response = client.get(
        "/api/v1/admin/users",
        params={"q": "student-a@example.edu"},
        headers={
            "Authorization": f"Bearer {admin_tokens['access_token']}",
            "X-Correlation-Id": "corr-access-1",
        },
    )
    assert response.status_code in {200, 403}
    record = next(
        item for item in _access_records(caplog) if item.correlation_id_hint == "corr-access-1"
    )
    rendered = JsonFormatter("api").format(record)
    payload = json.loads(rendered)
    assert payload["route"] == "/api/v1/admin/users"
    assert payload["method"] == "GET"
    assert payload["status"] == response.status_code
    assert payload["correlation_id"] == "corr-access-1"
    assert isinstance(payload["duration_ms"], float)
    assert "student-a@example.edu" not in rendered
    assert "q=" not in rendered


@pytest.fixture(autouse=True)
def _enable_app_loggers(monkeypatch: pytest.MonkeyPatch) -> None:
    """Миграционные тесты вызывают alembic с alembic.ini: logging.config.fileConfig отключает
    уже созданные логгеры на весь прогон pytest (в сервисе API alembic не запускается)."""
    for name in ("app.access", "app.errors"):
        monkeypatch.setattr(logging.getLogger(name), "disabled", False)


@pytest.fixture(autouse=True)
def _mark_correlation(monkeypatch: pytest.MonkeyPatch) -> None:
    """Запоминает correlation id на записи лога в момент её создания (контекст запроса)."""
    original = logging.Logger.makeRecord

    def make_record(self, *args, **kwargs):  # noqa: ANN001, ANN002, ANN003, ANN202
        record = original(self, *args, **kwargs)
        record.correlation_id_hint = correlation_id_var.get()
        return record

    monkeypatch.setattr(logging.Logger, "makeRecord", make_record)


def test_json_formatter_outputs_utc_json_with_context_and_exception() -> None:
    token = correlation_id_var.set("corr-fmt")
    try:
        try:
            raise ValueError("boom")
        except ValueError:
            record = logging.getLogger("app.test").makeRecord(
                "app.test",
                logging.ERROR,
                __file__,
                1,
                "failed %s",
                ("step",),
                sys.exc_info(),
                extra={"route": "/api/v1/x"},
            )
        payload = json.loads(JsonFormatter("worker").format(record))
    finally:
        correlation_id_var.reset(token)
    assert payload["ts"].endswith("Z")
    assert payload["level"] == "error"
    assert payload["service"] == "worker"
    assert payload["message"] == "failed step"
    assert payload["correlation_id"] == "corr-fmt"
    assert payload["route"] == "/api/v1/x"
    assert payload["exc_type"] == "ValueError"
    assert "boom" in payload["exception"]


def _broken_app() -> FastAPI:
    test_app = FastAPI()
    setup_observability(test_app)
    test_app.add_middleware(CorrelationIdMiddleware)

    @test_app.get("/api/v1/broken/{item_id}")
    async def broken(item_id: str) -> None:
        raise RuntimeError(f"secret detail {item_id}")

    return test_app


def test_unhandled_exception_returns_json_500_with_correlation_id(
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.INFO)
    with TestClient(_broken_app()) as test_client:
        response = test_client.get("/api/v1/broken/42", headers={"X-Correlation-Id": "corr-500"})
    assert response.status_code == 500
    assert response.headers["content-type"] == "application/json"
    assert response.headers["x-correlation-id"] == "corr-500"
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.json() == {
        "detail": {
            "code": "INTERNAL_ERROR",
            "message": "Internal server error",
            "correlation_id": "corr-500",
        }
    }
    assert "secret detail" not in response.text
    error = next(item for item in caplog.records if item.name == "app.errors")
    assert error.correlation_id_hint == "corr-500"
    assert error.exc_info is not None
    access = [item for item in _access_records(caplog) if item.correlation_id_hint == "corr-500"]
    assert access and access[-1].status == 500
    assert access[-1].route == "/api/v1/broken/{item_id}"
    assert (
        _metric_value(
            "proctoring_http_server_errors_total",
            {"method": "GET", "route": "/api/v1/broken/{item_id}"},
        )
        >= 1
    )


def test_http_metrics_use_route_templates_and_bounded_labels() -> None:
    with TestClient(app) as test_client:
        before = _metric_value(
            "proctoring_http_requests_total",
            {"method": "GET", "route": "/api/v1/health", "status": "200"},
        )
        assert test_client.get("/api/v1/health").status_code == 200
        assert test_client.get("/api/v1/no-such-endpoint/abc123").status_code == 404
    after = _metric_value(
        "proctoring_http_requests_total",
        {"method": "GET", "route": "/api/v1/health", "status": "200"},
    )
    assert after == before + 1
    exposition = generate_latest().decode()
    assert 'route="__unmatched__"' in exposition
    assert "no-such-endpoint" not in exposition
    assert "abc123" not in exposition


def test_api_responses_forbid_mime_sniffing() -> None:
    with TestClient(app) as test_client:
        response = test_client.get("/api/v1/health")
    assert response.headers.get_list("x-content-type-options") == ["nosniff"]


def test_route_template_for_request_rejected_before_routing() -> None:
    scope = {
        "type": "http",
        "path": "/api/v1/sessions/3f2a/answers",
        "method": "PATCH",
        "app": app,
        "headers": [],
    }
    assert route_template(scope) == "/api/v1/sessions/{session_id}/answers"
    scope["path"] = "/api/v1/unknown/thing"
    assert route_template(scope) == metrics.UNMATCHED_ROUTE


def test_metrics_are_not_served_by_the_public_application() -> None:
    with TestClient(app) as test_client:
        assert test_client.get("/metrics").status_code == 404
        assert test_client.get("/api/v1/metrics").status_code == 404


def test_internal_metrics_server_exposes_prometheus_text() -> None:
    server = start_metrics_server(0, "127.0.0.1")
    try:
        port = server.server_port
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/metrics", timeout=5) as response:  # noqa: S310
            body = response.read().decode()
    finally:
        server.shutdown()
        server.server_close()
    assert "proctoring_build_info" in body
    assert "proctoring_http_request_duration_seconds" in body


def test_websocket_connections_gauge_tracks_open_sockets() -> None:
    ws_app = FastAPI()
    ws_app.add_middleware(CorrelationIdMiddleware)
    observed: list[float] = []

    @ws_app.websocket("/api/v1/ws/echo")
    async def echo(websocket: WebSocket) -> None:
        await websocket.accept()
        observed.append(_metric_value("proctoring_ws_connections", {}))
        await websocket.receive_text()
        await websocket.close()

    baseline = _metric_value("proctoring_ws_connections", {})
    opened = _metric_value("proctoring_ws_connections_opened_total", {})
    with TestClient(ws_app) as test_client, test_client.websocket_connect("/api/v1/ws/echo") as ws:
        ws.send_text("bye")
    assert observed == [baseline + 1]
    assert _metric_value("proctoring_ws_connections", {}) == baseline
    assert _metric_value("proctoring_ws_connections_opened_total", {}) == opened + 1


def test_domain_metric_helpers_bound_label_values() -> None:
    before = _metric_value("proctoring_events_ingested_total", {"event_type": "other"})
    metrics.record_events_ingested(["PHONE_DETECTED", "totally-made-up"])
    assert _metric_value("proctoring_events_ingested_total", {"event_type": "other"}) == before + 1
    assert _metric_value("proctoring_events_ingested_total", {"event_type": "PHONE_DETECTED"}) >= 1
    metrics.record_evidence_upload_failure("weird reason")
    assert _metric_value("proctoring_evidence_upload_failures_total", {"reason": "other"}) >= 1
    metrics.record_heartbeat({"ai_engine": "WASM", "camera": False})
    assert (
        _metric_value("proctoring_heartbeats_total", {"ai_engine": "wasm", "camera": "lost"}) >= 1
    )
    metrics.record_heartbeat(None)  # не бросает
    metrics.record_worker_cycle({"finalized": 2, "offline": 0}, 0.3)
    assert _metric_value("proctoring_worker_actions_total", {"action": "finalized"}) >= 2
    with metrics.track_ws_subscription("review"):
        assert _metric_value("proctoring_ws_subscriptions", {"audience": "review"}) >= 1


def test_database_pool_collector_reports_pool_state() -> None:
    families = {family.name: family for family in DatabasePoolCollector().collect()}
    assert "proctoring_db_pool_connections" in families
    states = {
        sample.labels["state"] for sample in families["proctoring_db_pool_connections"].samples
    }
    assert {"checked_out", "checked_in", "overflow"} <= states


def test_heartbeat_collector_reads_worker_heartbeat_file(tmp_path: Path) -> None:
    heartbeat = tmp_path / "worker-heartbeat"
    collector = HeartbeatFileCollector(str(heartbeat))
    assert list(collector.collect()) == []
    now = int(time.time())
    heartbeat.write_text(f"{now}\n", encoding="ascii")
    [family] = list(collector.collect())
    assert family.name == "proctoring_worker_heartbeat_timestamp_seconds"
    assert family.samples[0].value == now


def test_launcher_runs_module_as_main_with_arguments(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    module = tmp_path / "ops_probe_module.py"
    module.write_text(
        "import sys, json, logging\n"
        "if __name__ == '__main__':\n"
        "    logging.basicConfig(level=logging.DEBUG, format='%(message)s')\n"
        "    RESULT.append(sys.argv[1:])\n",
        encoding="utf-8",
    )
    result: list[list[str]] = []
    monkeypatch.syspath_prepend(str(tmp_path))
    monkeypatch.setattr("builtins.RESULT", result, raising=False)
    monkeypatch.setattr(sys, "argv", list(sys.argv))
    observability_main(["--service", "worker", "--metrics-port", "0", "ops_probe_module", "--loop"])
    assert result == [["--loop"]]
    root = logging.getLogger()
    assert any(getattr(handler, "_proctoring_handler", False) for handler in root.handlers)


def test_minio_probe_times_out_without_piling_up_threads(monkeypatch: pytest.MonkeyPatch) -> None:
    import app.api as api_module

    monkeypatch.setattr(api_module, "PROBE_TIMEOUT_SECONDS", 0.2)
    calls: list[float] = []

    class HangingStorage:
        def ping(self) -> bool:
            calls.append(time.monotonic())
            time.sleep(0.6)
            return True

    async def scenario() -> tuple[str, str, float]:
        started = time.monotonic()
        first = await api_module.probe_minio(HangingStorage())
        second = await api_module.probe_minio(HangingStorage())
        return first.status, second.status, time.monotonic() - started

    first, second, elapsed = asyncio.run(scenario())
    assert (first, second) == ("error", "error")
    assert len(calls) == 1  # вторая проба не запускалась, пока первая висит
    assert elapsed < 0.6
    time.sleep(0.7)

    class HealthyStorage:
        def ping(self) -> bool:
            return True

    assert asyncio.run(api_module.probe_minio(HealthyStorage())).status == "ok"


def test_unknown_http_methods_do_not_create_metric_labels() -> None:
    with TestClient(app) as test_client:
        response = test_client.request("BREW", "/api/v1/health")
    assert response.status_code == 405
    exposition = generate_latest().decode()
    assert 'method="BREW"' not in exposition
    assert 'method="OTHER",route="/api/v1/health",status="405"' in exposition


def test_state_metrics_refresh_queries_the_database(
    session_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app.api as api_module
    import app.db as app_db
    import app.evidence_storage as storage_module
    from app.observability import refresh_state_metrics
    from tests.conftest import IS_MYSQL

    engine = session_factory.kw["bind"]
    monkeypatch.setattr(app_db, "engine", engine)
    monkeypatch.setattr(api_module, "engine", engine)
    monkeypatch.setattr(storage_module, "get_evidence_storage", object)  # без ping: не проверяется
    before = _metric_value("proctoring_state_refresh_timestamp_seconds", {})
    asyncio.run(refresh_state_metrics())
    assert _metric_value("proctoring_state_refresh_timestamp_seconds", {}) > before
    assert _metric_value("proctoring_dependency_up", {"dependency": "mysql"}) == 1
    assert _metric_value("proctoring_active_exam_sessions", {}) == 0
    assert _metric_value("proctoring_exam_sessions", {"status": "IN_PROGRESS"}) == 0
    assert _metric_value("proctoring_incidents_open", {"status": "NEEDS_REVIEW"}) == 0
    if IS_MYSQL:
        assert _metric_value("proctoring_mysql_threads_connected", {}) >= 1
        assert _metric_value("proctoring_mysql_max_connections", {}) > 0

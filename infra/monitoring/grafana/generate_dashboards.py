# ruff: noqa: E501 - PromQL expressions are kept on one line for readability
"""Generate the provisioned Grafana dashboards (ТЗ §25: exams, API, realtime, storage, AI quality,
incidents) into infra/monitoring/grafana/dashboards/*.json.

    python3 infra/monitoring/grafana/generate_dashboards.py

Edit the panel lists below and re-run; the JSON files are committed so that Grafana provisioning
works without Python on the server. Datasource uid "prometheus" (provisioning/datasources).
Gauges that every API replica reports from the same database (sessions, incidents, MySQL, Redis)
are aggregated with max(); per-replica values (HTTP, pool, WebSocket) with sum().
"""

import json
from pathlib import Path

OUT = Path(__file__).resolve().parent / "dashboards"
DS = {"type": "prometheus", "uid": "prometheus"}
API = 'job="proctoring-api"'
AUTOSAVE = 'method="PATCH",route="/api/v1/sessions/{session_id}/answers"'


def target(expr: str, legend: str = "", ref: str = "A") -> dict:
    return {"datasource": DS, "expr": expr, "legendFormat": legend, "refId": ref, "range": True}


def panel(kind: str, title: str, targets: list[dict], unit: str = "short", **extra) -> dict:
    body = {
        "type": kind,
        "title": title,
        "datasource": DS,
        "targets": [{**item, "refId": chr(ord("A") + index)} for index, item in enumerate(targets)],
        "fieldConfig": {"defaults": {"unit": unit}, "overrides": []},
        "options": {},
    }
    if kind == "timeseries":
        body["fieldConfig"]["defaults"]["custom"] = {"lineWidth": 2, "fillOpacity": 10}
        body["options"] = {"legend": {"displayMode": "list", "placement": "bottom"}}
    if kind == "stat":
        body["options"] = {"reduceOptions": {"calcs": ["lastNotNull"]}, "colorMode": "value"}
    thresholds = extra.pop("thresholds", None)
    if thresholds is not None:
        body["fieldConfig"]["defaults"]["thresholds"] = {
            "mode": "absolute",
            "steps": [{"color": "green", "value": None}]
            + [{"color": color, "value": value} for value, color in thresholds],
        }
        if kind == "timeseries":
            body["fieldConfig"]["defaults"]["custom"]["thresholdsStyle"] = {"mode": "line"}
    body.update(extra)
    return body


def layout(panels: list[dict]) -> list[dict]:
    """Stats in rows of four (h=4), time series in rows of two (h=8)."""
    x = y = 0
    row_height = 0
    for index, item in enumerate(panels, start=1):
        width, height = (6, 4) if item["type"] == "stat" else (12, 8)
        if x + width > 24:
            x, y = 0, y + row_height
            row_height = 0
        item["id"] = index
        item["gridPos"] = {"x": x, "y": y, "w": width, "h": height}
        x += width
        row_height = max(row_height, height)
    return panels


def dashboard(uid: str, title: str, panels: list[dict], tags: list[str]) -> dict:
    return {
        "uid": uid,
        "title": title,
        "tags": ["proctoring", *tags],
        "timezone": "utc",
        "schemaVersion": 39,
        "version": 1,
        "editable": False,
        "refresh": "30s",
        "time": {"from": "now-3h", "to": "now"},
        "panels": layout(panels),
        "templating": {"list": []},
        "annotations": {"list": []},
    }


def p95(selector: str, by: str = "") -> str:
    group = f"le, {by}" if by else "le"
    return (
        f"histogram_quantile(0.95, sum by ({group}) "
        f"(rate(proctoring_http_request_duration_seconds_bucket{{{selector}}}[5m])))"
    )


DASHBOARDS = {
    "api": dashboard(
        "proctoring-api",
        "Proctoring / API",
        [
            panel(
                "stat",
                "Requests/s",
                [target(f"sum(rate(proctoring_http_requests_total{{{API}}}[5m]))")],
                "reqps",
            ),
            panel(
                "stat",
                "5xx ratio",
                [
                    target(
                        f"sum(rate(proctoring_http_server_errors_total{{{API}}}[5m])) / sum(rate(proctoring_http_requests_total{{{API}}}[5m]))"
                    )
                ],
                "percentunit",
                thresholds=[(0.01, "orange"), (0.02, "red")],
            ),
            panel(
                "stat",
                "REST p95",
                [target(p95(f'{API},route!~".*/ws/.*"'))],
                "s",
                thresholds=[(0.4, "orange"), (0.5, "red")],
            ),
            panel(
                "stat",
                "Autosave p95",
                [target(p95(f"{API},{AUTOSAVE}"))],
                "s",
                thresholds=[(0.6, "orange"), (0.8, "red")],
            ),
            panel(
                "timeseries",
                "Requests/s by status class",
                [
                    target(
                        f'sum by (class) (label_replace(rate(proctoring_http_requests_total{{{API}}}[5m]), "class", "${{1}}xx", "status", "(\\\\d).."))',
                        "{{class}}",
                    )
                ],
                "reqps",
            ),
            panel(
                "timeseries",
                "p95 latency by route (top 10)",
                [target(f"topk(10, {p95(API, 'route')})", "{{route}}")],
                "s",
                thresholds=[(0.5, "red")],
            ),
            panel(
                "timeseries",
                "In-flight requests per replica",
                [target(f"proctoring_http_requests_in_flight{{{API}}}", "{{instance}}")],
            ),
            panel(
                "timeseries",
                "5xx/s by route",
                [
                    target(
                        f"sum by (route) (rate(proctoring_http_server_errors_total{{{API}}}[5m]))",
                        "{{route}}",
                    )
                ],
                "reqps",
            ),
            panel(
                "timeseries",
                "DB pool (sum over replicas)",
                [
                    target(
                        f"sum by (state) (proctoring_db_pool_connections{{{API}}})", "{{state}}"
                    ),
                    target(f"sum(proctoring_db_pool_size{{{API}}})", "pool size"),
                ],
            ),
            panel(
                "timeseries",
                "MySQL connections",
                [
                    target("max(proctoring_mysql_threads_connected)", "threads connected"),
                    target("max(proctoring_mysql_max_connections)", "max_connections"),
                ],
            ),
            panel(
                "timeseries",
                "Redis memory",
                [
                    target("max(proctoring_redis_used_memory_bytes)", "used"),
                    target("max(proctoring_redis_maxmemory_bytes)", "maxmemory"),
                ],
                "bytes",
            ),
            panel(
                "timeseries",
                "Process CPU / RSS per replica",
                [
                    target(f"rate(process_cpu_seconds_total{{{API}}}[5m])", "cpu {{instance}}"),
                    target(f"process_resident_memory_bytes{{{API}}} / 1e9", "rss GB {{instance}}"),
                ],
            ),
            panel(
                "timeseries",
                "Dependency probes (1 = up)",
                [target("min by (dependency) (proctoring_dependency_up)", "{{dependency}}")],
            ),
            panel("timeseries", "Scrape targets up", [target("up", "{{job}} {{instance}}")]),
        ],
        ["api"],
    ),
    "exams": dashboard(
        "proctoring-exams",
        "Proctoring / Exams",
        [
            panel("stat", "Active exam sessions", [target("max(proctoring_active_exam_sessions)")]),
            panel(
                "stat",
                "Heartbeats/s",
                [target("sum(rate(proctoring_heartbeats_total[5m]))")],
                "reqps",
            ),
            panel(
                "stat",
                "Autosaves/s",
                [target(f"sum(rate(proctoring_http_requests_total{{{AUTOSAVE}}}[5m]))")],
                "reqps",
            ),
            panel(
                "stat",
                "Worker heartbeat age",
                [target("time() - max(proctoring_worker_heartbeat_timestamp_seconds)")],
                "s",
                thresholds=[(180, "orange"), (300, "red")],
            ),
            panel(
                "timeseries",
                "Open sessions by status",
                [target("max by (status) (proctoring_exam_sessions)", "{{status}}")],
            ),
            panel(
                "timeseries",
                "Session lifecycle calls/s",
                [
                    target(
                        'sum by (route) (rate(proctoring_http_requests_total{route=~"/api/v1/sessions(/\\\\{session_id\\\\}/(start|submit|consent|system-check))?",method="POST"}[5m]))',
                        "{{route}}",
                    )
                ],
                "reqps",
            ),
            panel(
                "timeseries",
                "Autosave p95",
                [target(p95(AUTOSAVE), "p95")],
                "s",
                thresholds=[(0.8, "red")],
            ),
            panel(
                "timeseries",
                "Autosave responses by status",
                [
                    target(
                        f"sum by (status) (rate(proctoring_http_requests_total{{{AUTOSAVE}}}[5m]))",
                        "{{status}}",
                    )
                ],
                "reqps",
            ),
            panel(
                "timeseries",
                "Worker actions per hour",
                [
                    target(
                        "sum by (action) (increase(proctoring_worker_actions_total[1h]))",
                        "{{action}}",
                    )
                ],
            ),
            panel(
                "timeseries",
                "Worker cycle p95",
                [
                    target(
                        "histogram_quantile(0.95, sum by (le) (rate(proctoring_worker_cycle_duration_seconds_bucket[15m])))",
                        "p95",
                    )
                ],
                "s",
            ),
        ],
        ["exams"],
    ),
    "realtime": dashboard(
        "proctoring-realtime",
        "Proctoring / Realtime",
        [
            panel("stat", "WebSocket connections", [target("sum(proctoring_ws_connections)")]),
            panel(
                "stat",
                "WS connects/min (reconnect_rate)",
                [target("sum(rate(proctoring_ws_connections_opened_total[5m])) * 60")],
            ),
            panel(
                "stat",
                "Events/s (events_per_second)",
                [target("sum(rate(proctoring_events_ingested_total[1m]))")],
                "reqps",
            ),
            panel(
                "stat",
                "Sync-state calls/min",
                [
                    target(
                        'sum(rate(proctoring_http_requests_total{route="/api/v1/sessions/{session_id}/sync-state"}[5m])) * 60'
                    )
                ],
            ),
            panel(
                "timeseries",
                "WebSocket connections per replica",
                [target("proctoring_ws_connections", "{{instance}}")],
            ),
            panel(
                "timeseries",
                "Subscriptions by audience",
                [target("sum by (audience) (proctoring_ws_subscriptions)", "{{audience}}")],
            ),
            panel(
                "timeseries",
                "Events/s by type",
                [
                    target(
                        "sum by (event_type) (rate(proctoring_events_ingested_total[5m]))",
                        "{{event_type}}",
                    )
                ],
                "reqps",
            ),
            panel(
                "timeseries",
                "Event batch responses by status",
                [
                    target(
                        'sum by (status) (rate(proctoring_http_requests_total{route="/api/v1/sessions/{session_id}/events"}[5m]))',
                        "{{status}}",
                    )
                ],
                "reqps",
            ),
        ],
        ["realtime"],
    ),
    "storage": dashboard(
        "proctoring-storage",
        "Proctoring / Storage",
        [
            panel(
                "stat",
                "Evidence uploads/min",
                [target("sum(rate(proctoring_evidence_uploads_total[5m])) * 60")],
            ),
            panel(
                "stat",
                "Upload failures/min",
                [target("sum(rate(proctoring_evidence_upload_failures_total[5m])) * 60")],
                thresholds=[(1, "orange")],
            ),
            panel(
                "stat",
                "Last backup age",
                [target("time() - max(proctoring_backup_last_success_timestamp_seconds)")],
                "s",
                thresholds=[(1200, "orange"), (1800, "red")],
            ),
            panel(
                "stat",
                "MinIO free",
                [target("min(minio_cluster_capacity_usable_free_bytes)")],
                "bytes",
            ),
            panel(
                "timeseries",
                "Uploads by kind / failures by reason",
                [
                    target(
                        "sum by (kind) (rate(proctoring_evidence_uploads_total[5m]))", "ok {{kind}}"
                    ),
                    target(
                        "sum by (reason) (rate(proctoring_evidence_upload_failures_total[5m]))",
                        "failed {{reason}}",
                    ),
                ],
                "reqps",
            ),
            panel(
                "timeseries",
                "Bucket size (minio_capacity_used)",
                [target("sum by (bucket) (minio_bucket_usage_total_bytes)", "{{bucket}}")],
                "bytes",
            ),
            panel(
                "timeseries",
                "Host filesystem free",
                [
                    target(
                        'node_filesystem_avail_bytes{fstype!~"tmpfs|overlay|squashfs"} / node_filesystem_size_bytes{fstype!~"tmpfs|overlay|squashfs"}',
                        "{{mountpoint}}",
                    )
                ],
                "percentunit",
                thresholds=[(0.15, "orange")],
            ),
            panel(
                "timeseries",
                "Backup duration / root size",
                [
                    target("max(proctoring_backup_last_duration_seconds)", "duration s"),
                    target("max(proctoring_backup_root_bytes) / 1e9", "root GB"),
                ],
            ),
            panel(
                "timeseries",
                "Media downloads by status",
                [
                    target(
                        'sum by (status) (rate(proctoring_http_requests_total{route="/api/v1/media/{token}"}[5m]))',
                        "{{status}}",
                    )
                ],
                "reqps",
            ),
        ],
        ["storage"],
    ),
    "ai": dashboard(
        "proctoring-ai",
        "Proctoring / AI quality",
        [
            panel(
                "stat",
                "Client AI fallback rate",
                [
                    target(
                        'sum(rate(proctoring_heartbeats_total{ai_engine!="mediapipe",ai_engine!="webgpu"}[15m])) / sum(rate(proctoring_heartbeats_total[15m]))'
                    )
                ],
                "percentunit",
            ),
            panel(
                "stat",
                "Camera loss rate",
                [
                    target(
                        'sum(rate(proctoring_heartbeats_total{camera="lost"}[15m])) / sum(rate(proctoring_heartbeats_total[15m]))'
                    )
                ],
                "percentunit",
                thresholds=[(0.05, "orange")],
            ),
            panel(
                "stat",
                "AI events/min",
                [
                    target(
                        'sum(rate(proctoring_events_ingested_total{event_type=~"FACE_MISSING|MULTIPLE_FACES|HEAD_AWAY|PHONE_DETECTED|BOOK_PAPER_DETECTED|VOICE_ACTIVITY|MULTIPLE_SPEAKERS"}[5m])) * 60'
                    )
                ],
            ),
            panel(
                "stat",
                "Technical events/min",
                [
                    target(
                        'sum(rate(proctoring_events_ingested_total{event_type=~"CAMERA_LOST|MIC_LOST|NETWORK_LOST"}[5m])) * 60'
                    )
                ],
            ),
            panel(
                "timeseries",
                "Heartbeats by AI engine",
                [
                    target(
                        "sum by (ai_engine) (rate(proctoring_heartbeats_total[5m]))",
                        "{{ai_engine}}",
                    )
                ],
                "reqps",
            ),
            panel(
                "timeseries",
                "Heartbeats by camera state",
                [target("sum by (camera) (rate(proctoring_heartbeats_total[5m]))", "{{camera}}")],
                "reqps",
            ),
            panel(
                "timeseries",
                "Detector events/s by type",
                [
                    target(
                        'sum by (event_type) (rate(proctoring_events_ingested_total{event_type=~"FACE_MISSING|MULTIPLE_FACES|HEAD_AWAY|PHONE_DETECTED|BOOK_PAPER_DETECTED|VOICE_ACTIVITY|MULTIPLE_SPEAKERS"}[5m]))',
                        "{{event_type}}",
                    )
                ],
                "reqps",
            ),
            panel(
                "timeseries",
                "Technical events/s",
                [
                    target(
                        'sum by (event_type) (rate(proctoring_events_ingested_total{event_type=~"CAMERA_LOST|MIC_LOST|NETWORK_LOST"}[5m]))',
                        "{{event_type}}",
                    )
                ],
                "reqps",
            ),
        ],
        ["ai"],
    ),
    "incidents": dashboard(
        "proctoring-incidents",
        "Proctoring / Incidents",
        [
            panel(
                "stat",
                "Awaiting review",
                [target('max(proctoring_incidents_open{status="NEEDS_REVIEW"})')],
            ),
            panel(
                "stat", "Appealed", [target('max(proctoring_incidents_open{status="APPEALED"})')]
            ),
            panel(
                "stat",
                "Incidents/hour (incident_rate)",
                [target("sum(increase(proctoring_incidents_created_total[1h]))")],
            ),
            panel(
                "stat",
                "High-severity events/hour",
                [
                    target(
                        'sum(increase(proctoring_events_ingested_total{event_type=~"MULTIPLE_FACES|PHONE_DETECTED|SCREEN_SHARE_STOP|SCREEN_TRACK_ENDED|MULTIPLE_SPEAKERS"}[1h]))'
                    )
                ],
            ),
            panel(
                "timeseries",
                "Open incidents by status",
                [target("max by (status) (proctoring_incidents_open)", "{{status}}")],
            ),
            panel(
                "timeseries",
                "Incidents created by kind",
                [
                    target(
                        "sum by (kind) (rate(proctoring_incidents_created_total[15m])) * 3600",
                        "{{kind}} /h",
                    )
                ],
            ),
            panel(
                "timeseries",
                "Review / appeal API calls",
                [
                    target(
                        'sum by (route) (rate(proctoring_http_requests_total{route=~"/api/v1/incidents.*|/api/v1/appeals.*",method="POST"}[15m]))',
                        "{{route}}",
                    )
                ],
                "reqps",
            ),
        ],
        ["incidents"],
    ),
}


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    for name, body in DASHBOARDS.items():
        (OUT / f"{name}.json").write_text(json.dumps(body, indent=1, ensure_ascii=False) + "\n")
    print(f"wrote {len(DASHBOARDS)} dashboards to {OUT}")


if __name__ == "__main__":
    main()

"""AI-модели/версии и профили чувствительности (ТЗ §10, §15, §32)."""

from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_ai_models_versions(client, admin_headers, teacher_headers):
    r = await client.get("/api/v1/ai/models", headers=teacher_headers)
    assert r.status_code == 200
    # модели эталона OpenProctorAI (ADR-022): face-api.js и COCO-SSD; MediaPipe/ONNX-модели выведены из snapshot
    face = next(m for m in r.json() if m["code"] == "face_api")
    assert face["active_version"] == "face_api-0.22.2" and face["limitations"] and face["runtime"] == "tfjs"
    r = await client.get("/api/v1/ai/models/active", headers=teacher_headers)
    active = r.json()
    assert active["coco_ssd"] == "coco_ssd-mobilenet_v2-2.2.2" and active["face_api"] == "face_api-0.22.2"
    assert not {"face_landmarker", "face_embedder", "object_detector"} & set(active)
    assert (await client.post(f"/api/v1/ai/models/{face['id']}/versions", json={"version": "v2"}, headers=teacher_headers)).status_code == 403
    r = await client.post(f"/api/v1/ai/models/{face['id']}/versions", json={"version": "face_api-0.22.3", "sha256": "a" * 64, "metrics": {"precision": 0.91, "recall": 0.88}, "supported_backends": ["webgl", "cpu"]}, headers=admin_headers)
    assert r.status_code == 201, r.text
    vid = r.json()["id"]
    assert r.json()["is_active"] is False
    assert (await client.post(f"/api/v1/ai/models/{face['id']}/versions", json={"version": "face_api-0.22.3"}, headers=admin_headers)).status_code == 422
    r = await client.post(f"/api/v1/ai/models/{face['id']}/versions/{vid}/activate", headers=admin_headers)
    assert r.status_code == 200 and r.json()["is_active"] is True
    r = await client.get(f"/api/v1/ai/models/{face['id']}", headers=teacher_headers)
    assert r.json()["active_version"] == "face_api-0.22.3" and sum(v["is_active"] for v in r.json()["versions"]) == 1
    r = await client.patch(f"/api/v1/ai/models/{face['id']}", json={"limitations": "Обновлённая model card"}, headers=admin_headers)
    assert r.json()["limitations"] == "Обновлённая model card"


@pytest.mark.asyncio
async def test_ai_profiles_custom_versioning_preview(client, admin_headers, teacher_headers):
    r = await client.get("/api/v1/ai/profiles", headers=teacher_headers)
    assert r.status_code == 200
    system = {p["kind"]: p for p in r.json() if p["is_system"]}
    assert set(system) == {"low", "balanced", "strict"} and system["balanced"]["is_default"] is True
    assert (await client.patch(f"/api/v1/ai/profiles/{system['strict']['id']}", json={"name": "x"}, headers=admin_headers)).status_code == 403
    assert (await client.delete(f"/api/v1/ai/profiles/{system['strict']['id']}", headers=admin_headers)).status_code == 403
    assert (await client.post("/api/v1/ai/profiles", json={"name": "x", "base": "balanced"}, headers=teacher_headers)).status_code == 403

    # валидация по profiles.json
    assert (await client.post("/api/v1/ai/profiles", json={"name": "bad", "base": "balanced", "config": {"weights": {"unknown_signal": 0.5}}}, headers=admin_headers)).status_code == 422
    assert (await client.post("/api/v1/ai/profiles", json={"name": "bad", "base": "balanced", "config": {"levels": {"medium": 0.8, "high": 0.5}}}, headers=admin_headers)).status_code == 422
    assert (await client.post("/api/v1/ai/profiles", json={"name": "bad", "base": "balanced", "config": {"evidence_pre_seconds": 2}}, headers=admin_headers)).status_code == 422
    assert (await client.post("/api/v1/ai/profiles", json={"name": "bad", "base": "balanced", "config": {"foo": 1}}, headers=admin_headers)).status_code == 422

    r = await client.post("/api/v1/ai/profiles", json={"name": "Кафедральный", "base": "balanced", "config": {"weights": {"phone": 0.9}}, "disabled_signals": ["gaze_away"], "change_note": "accommodation: gaze off"}, headers=admin_headers)
    assert r.status_code == 201, r.text
    c1 = r.json()
    assert c1["kind"] == "custom" and c1["version"] == "custom-1" and c1["config"]["weights"]["phone"] == 0.9 and c1["config"]["weights"]["face_missing"] == 0.35
    assert c1["config"]["author"] and c1["config"]["created_at"] and c1["disabled_signals"] == ["gaze_away"]

    r = await client.patch(f"/api/v1/ai/profiles/{c1['id']}", json={"config": {"levels": {"medium": 0.3, "high": 0.6}}, "change_note": "ниже пороги"}, headers=admin_headers)
    assert r.status_code == 200, r.text
    c2 = r.json()
    assert c2["id"] != c1["id"] and c2["version"] == "custom-2" and c2["change_note"] == "ниже пороги" and c2["config"]["weights"]["phone"] == 0.9 and c2["config"]["levels"]["high"] == 0.6
    assert (await client.get(f"/api/v1/ai/profiles/{c1['id']}", headers=admin_headers)).json()["is_active"] is False

    # preview: риск считается формулой OpenProctorAI (ADR-022) и не зависит от весов профиля — профиль задаёт группировку
    events = [{"event_type": "PHONE_DETECTED", "started_at": 100, "ended_at": 103, "confidence": 0.9, "quality": 0.9}]
    r = await client.post(f"/api/v1/ai/profiles/{c2['id']}/preview", json={"events": events}, headers=teacher_headers)
    assert r.status_code == 200, r.text
    custom_score = r.json()["result"]["score"]
    r = await client.post(f"/api/v1/ai/profiles/{system['balanced']['id']}/preview", json={"events": events}, headers=admin_headers)
    assert r.status_code == 200 and custom_score == r.json()["result"]["score"] == 0.2  # max(1·20, 4·5) / 100
    assert r.json()["incidents"] and r.json()["profile"]["risk_formula"]["version"] == "openproctor-risk-2.0"
    r = await client.post(f"/api/v1/ai/profiles/{c2['id']}/preview", json={"events": [{"event_type": "GAZE_AWAY", "started_at": 0, "ended_at": 30}]}, headers=admin_headers)
    assert r.json()["result"]["score"] == 0.0  # отключённый сигнал не влияет (ТЗ §27)

    r = await client.post(f"/api/v1/ai/profiles/{c2['id']}/set-default", headers=admin_headers)
    assert r.status_code == 200 and r.json()["is_default"] is True
    r = await client.get("/api/v1/ai/profiles", headers=teacher_headers)
    defaults = [p["id"] for p in r.json() if p["is_default"]]
    assert defaults == [c2["id"]]
    r = await client.get("/api/v1/ai/catalog", headers=teacher_headers)
    assert r.status_code == 200 and "phone" in r.json()["signals"] and any(e["type"] == "PHONE_DETECTED" for e in r.json()["events"]) and "face_presence" in r.json()["detectors"]

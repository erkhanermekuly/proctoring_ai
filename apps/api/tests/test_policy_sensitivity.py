"""Секция чувствительности OpenProctorAI в политике: валидация, дефолты, заморозка в snapshot сессии (ADR-007, ADR-022)."""

from __future__ import annotations

import pytest

DEFAULTS = {
    "gaze_sensitivity": 55, "head_movement_sensitivity": 55, "phone_detection_sensitivity": 60, "multiple_person_sensitivity": 65, "audio_sensitivity": 55, "tab_switch_sensitivity": 70,
    "object_confidence": 0.25, "detect_noise": True,
}


@pytest.mark.asyncio
async def test_sensitivity_validation_defaults_and_snapshot(client, admin_headers, teacher_headers, student2_headers, start_exam_session):
    r = await client.get("/api/v1/policies", headers=teacher_headers)
    template = next(p for p in r.json() if p["mode"] == "HYBRID" and p["is_template"])
    assert template["sensitivity"] == DEFAULTS and template["identity"]["threshold"] == 0.4 and template["detectors"]["gaze_proxy"] is True

    base = {"name": "Чувствительность", "template_id": template["id"]}
    for bad in ({"gaze_sensitivity": 101}, {"audio_sensitivity": -1}, {"object_confidence": 0.9}, {"object_confidence": 0.05}, {"detect_noise": "yes"}, {"tab_switch_sensitivity": True}, {"unknown_slider": 10}):
        r = await client.post("/api/v1/policies", json={**base, "sensitivity": bad}, headers=admin_headers)
        assert r.status_code == 422, (bad, r.text)
    assert (await client.post("/api/v1/policies", json={**base, "sensitivity": [1, 2]}, headers=admin_headers)).status_code == 422

    # частичная секция дополняется значениями по умолчанию; границы диапазонов допустимы
    r = await client.post("/api/v1/policies", json={**base, "sensitivity": {"gaze_sensitivity": 80, "object_confidence": 0.85, "detect_noise": False, "tab_switch_sensitivity": 0}}, headers=admin_headers)
    assert r.status_code == 201, r.text
    policy = r.json()
    assert policy["sensitivity"] == {**DEFAULTS, "gaze_sensitivity": 80, "object_confidence": 0.85, "detect_noise": False, "tab_switch_sensitivity": 0}

    # snapshot сессии → requirements.sensitivity; изменение политики не влияет на уже созданную сессию (ADR-007)
    started = await start_exam_session(client, student2_headers, teacher_headers, student_email="student2@example.edu", title="Sensitivity exam", policy_id=policy["id"])
    sid = started["session_id"]
    req = started["session"]["requirements"]
    assert req["sensitivity"]["gaze_sensitivity"] == 80 and req["sensitivity"]["detect_noise"] is False and req["sensitivity"]["audio_sensitivity"] == 55
    r = await client.patch(f"/api/v1/policies/{policy['id']}", json={"sensitivity": {"gaze_sensitivity": 20}}, headers=admin_headers)
    assert r.status_code == 200 and r.json()["sensitivity"]["gaze_sensitivity"] == 20 and r.json()["sensitivity"]["detect_noise"] is True
    r = await client.get(f"/api/v1/sessions/{sid}", headers=student2_headers)
    assert r.json()["requirements"]["sensitivity"]["gaze_sensitivity"] == 80


@pytest.mark.asyncio
async def test_session_without_policy_gets_default_sensitivity(client, teacher_headers, student_headers, start_exam_session):
    started = await start_exam_session(client, student_headers, teacher_headers, student_email="student@example.edu", title="No policy sensitivity exam")
    req = started["session"]["requirements"]
    assert req["sensitivity"] == DEFAULTS and req["identity"]["threshold"] == 0.4


@pytest.mark.asyncio
async def test_bootstrap_upgrades_existing_database(client):
    """Существующая БД: шаблоны получают sensitivity, порог identity 0.4 и gaze_proxy; модели MediaPipe/ONNX деактивируются (ADR-022)."""
    from sqlalchemy import select

    from app.bootstrap import ensure_ai_models, ensure_ai_profiles, ensure_policies
    from app.core.db import get_session_factory
    from app.core.time import utcnow
    from app.models import AIModel, AIModelVersion, ProctoringPolicy

    async with get_session_factory()() as db:
        tpl = (await db.execute(select(ProctoringPolicy).where(ProctoringPolicy.organization_id.is_(None), ProctoringPolicy.mode == "HYBRID", ProctoringPolicy.is_template.is_(True)))).scalar_one()
        tpl.sensitivity = None
        tpl.identity = {**tpl.identity, "threshold": 0.6}
        tpl.thresholds = {**tpl.thresholds, "identity_threshold": 0.6}
        tpl.detectors = {**tpl.detectors, "gaze_proxy": False}
        legacy = AIModel(code="face_landmarker", name="MediaPipe Face Landmarker", task="face", runtime="mediapipe")
        db.add_all([tpl, legacy])
        await db.flush()
        db.add(AIModelVersion(model_id=legacy.id, version="face_landmarker-v1.0", is_active=True, released_at=utcnow()))
        await db.commit()
    async with get_session_factory()() as db:
        profiles = await ensure_ai_profiles(db, None)
        await ensure_policies(db, profiles, None)
        await ensure_ai_models(db)
        await db.commit()
    async with get_session_factory()() as db:
        tpl = (await db.execute(select(ProctoringPolicy).where(ProctoringPolicy.organization_id.is_(None), ProctoringPolicy.mode == "HYBRID", ProctoringPolicy.is_template.is_(True)))).scalar_one()
        assert tpl.sensitivity == DEFAULTS and tpl.identity["threshold"] == 0.4 and tpl.thresholds["identity_threshold"] == 0.4 and tpl.detectors["gaze_proxy"] is True
        v = (await db.execute(select(AIModelVersion).join(AIModel, AIModel.id == AIModelVersion.model_id).where(AIModel.code == "face_landmarker"))).scalar_one()
        assert v.is_active is False

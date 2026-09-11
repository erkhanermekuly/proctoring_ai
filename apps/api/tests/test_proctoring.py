"""Proctoring: события, инциденты, risk, evidence, консоль проктора, апелляции, offline (ТЗ §9, §13–§16, §23, §35)."""

from __future__ import annotations

import uuid
from datetime import timedelta

import pytest
from sqlalchemy import select

from app.core.db import get_session_factory
from app.core.time import utcnow
from app.models import AuditLog, Exam, ExamSession, User
from app.services import session_runtime


async def _start_session(client, student_headers, teacher_headers, *, student_email: str, title: str, **exam_kwargs):
    """Создаёт и запускает сессию для указанного студента на новом экзамене."""
    r = await client.post("/api/v1/questions/banks", json={"title": f"Bank {title}"}, headers=teacher_headers)
    bank_id = r.json()["id"]
    r = await client.post(f"/api/v1/questions/banks/{bank_id}/questions", json={"question_type": "true_false", "text": "2+2=4", "options": [{"text": "Верно", "is_correct": True}, {"text": "Неверно"}]}, headers=teacher_headers)
    qid = r.json()["id"]
    r = await client.post("/api/v1/exams", json={"title": title, "duration_minutes": 30, "require_identity": False, **exam_kwargs}, headers=teacher_headers)
    assert r.status_code == 201, r.text
    exam_id = r.json()["id"]
    await client.post(f"/api/v1/exams/{exam_id}/sections", json={"title": "S", "questions": [{"question_id": qid}]}, headers=teacher_headers)
    r = await client.post(f"/api/v1/exams/{exam_id}/publish", headers=teacher_headers)
    assert r.status_code == 200, r.text
    async with get_session_factory()() as db:
        st = (await db.execute(select(User).where(User.email == student_email))).scalar_one()
    await client.post(f"/api/v1/exams/{exam_id}/assignments", json={"user_ids": [st.id]}, headers=teacher_headers)
    r = await client.post("/api/v1/sessions", json={"exam_id": exam_id}, headers=student_headers)
    assert r.status_code == 201, r.text
    sid = r.json()["id"]
    await client.post(f"/api/v1/sessions/{sid}/system-check", json={"passed": True}, headers=student_headers)
    await client.post(f"/api/v1/sessions/{sid}/consent", json={"notice_version": "2026-09"}, headers=student_headers)
    r = await client.post(f"/api/v1/sessions/{sid}/start", headers=student_headers)
    assert r.json()["status"] == "IN_PROGRESS", r.text
    return exam_id, sid, qid


def _ev(event_type, start, end=None, seq=0, conf=0.9, quality=0.9, **extra):
    now = utcnow()
    return {"client_event_id": uuid.uuid4().hex, "seq": seq, "event_type": event_type, "source": extra.pop("source", "client_ai"), "detector": extra.pop("detector", None), "model_version": "test-1.0", "confidence": conf, "quality_score": quality, "started_at": (now + timedelta(seconds=start)).isoformat(), "ended_at": (now + timedelta(seconds=end)).isoformat() if end is not None else None, "payload": {}, **extra}


@pytest.mark.asyncio
async def test_events_incidents_risk_flow(client, student_headers, teacher_headers, proctor_headers, committee_headers):
    exam_id, sid, _ = await _start_session(client, student_headers, teacher_headers, student_email="student@example.edu", title="Proctoring flow")
    # неизвестный тип → 422; телефон (мгновенное нарушение OpenProctorAI) → сразу инцидент в очереди (ADR-022)
    r = await client.post(f"/api/v1/sessions/{sid}/events", json={"events": [{**_ev("PHONE_DETECTED", -10, -9.8, seq=1), "event_type": "UNKNOWN_X"}]}, headers=student_headers)
    assert r.status_code == 422
    r = await client.post(f"/api/v1/sessions/{sid}/events", json={"events": [_ev("PHONE_DETECTED", -10, -9.8, seq=1)]}, headers=student_headers)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["accepted"] == 1 and body["incidents_created"] == 1 and body["acked_event_seq"] == 1
    assert body["risk"]["score"] == 0.2 and body["risk"]["level"] == "low"  # max(1·20, 4·5) / 100
    # ещё телефон (объединяется с первым инцидентом) + голос → инцидент, technical отдельно
    batch = [_ev("PHONE_DETECTED", -8, -5, seq=2, conf=0.95), _ev("VOICE_ACTIVITY", -7, -3, seq=3, conf=0.7), _ev("CAMERA_LOST", -4, -2, seq=4, source="client_sensor"), _ev("PHONE_DETECTED", -8, -5, seq=2, conf=0.95)]
    batch[3]["client_event_id"] = batch[0]["client_event_id"]  # дубликат
    r = await client.post(f"/api/v1/sessions/{sid}/events", json={"events": batch, "client_time": utcnow().isoformat()}, headers=student_headers)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["accepted"] == 3 and body["duplicates"] == 1 and body["acked_event_seq"] == 4
    assert body["incidents_created"] >= 2 and body["risk"]["technical_score"] > 0
    # идемпотентность батча: полный повтор → все дубликаты
    r = await client.post(f"/api/v1/sessions/{sid}/events", json={"events": batch[:3]}, headers=student_headers)
    assert r.json()["accepted"] == 0 and r.json()["duplicates"] == 3

    r = await client.get(f"/api/v1/sessions/{sid}/incidents", headers=proctor_headers)
    incs = r.json()
    academic = [i for i in incs if not i["is_technical"]]
    technical = [i for i in incs if i["is_technical"]]
    assert academic and technical
    phone_inc = next(i for i in academic if i["incident_type"] == "PHONE_DETECTED")
    assert phone_inc["status"] == "NEEDS_REVIEW" and phone_inc["severity"] == "high" and phone_inc["factors"]["signals"]
    # объяснимость risk score (ТЗ §27)
    r = await client.get(f"/api/v1/sessions/{sid}/risk", headers=proctor_headers)
    assert r.status_code == 200
    expl = r.json()
    # n=3 (телефон ×2, голос) → 60; Σseverity = 4+4+3 = 11 → 55 → score 0.6, high
    assert expl["academic_score"] == 0.6 and expl["level"] == "high" and expl["violations"] == 3 and expl["total_severity"] == 11 and expl["profile"]["version"] == "openproctor-risk-2.0"
    phone = next(c for c in expl["contributions"] if c["signal"] == "phone")
    assert phone["count"] == 2 and phone["severity_sum"] == 8 and phone["event_type"] == "PHONE_DETECTED" and expl["contributions"][0]["signal"] == "phone"
    assert any(t["signal"] == "camera_lost" for t in expl["technical"]) and expl["technical_score"] == 0.2 and expl["unconfirmed"] == []
    assert expl["academic_score"] >= expl["contributions"][0]["contribution"]
    # студент не видит риск/события
    assert (await client.get(f"/api/v1/sessions/{sid}/risk", headers=student_headers)).status_code == 403
    assert (await client.get(f"/api/v1/sessions/{sid}/events", headers=student_headers)).status_code == 403

    # консоль проктора: очередь по risk, карточка, сообщение, ручной инцидент
    r = await client.get("/api/v1/proctor/exams", headers=proctor_headers)
    assert r.status_code == 200 and any(e["id"] == exam_id for e in r.json())  # владелец teacher, проктор — по назначению; admin видит всё
    r = await client.get(f"/api/v1/proctor/live?exam_id={exam_id}", headers=proctor_headers)
    assert r.status_code == 200, r.text
    parts = r.json()["participants"]
    assert parts and parts[0]["session_id"] == sid and parts[0]["risk"]["academic_score"] > 0.3 and parts[0]["incident_counts"]["NEEDS_REVIEW"] >= 1
    r = await client.post(f"/api/v1/proctor/sessions/{sid}/message", json={"template": "remove_objects"}, headers=proctor_headers)
    assert r.status_code == 200 and "уберите" in r.json()["text"].lower()
    r = await client.get(f"/api/v1/proctor/sessions/{sid}/messages", headers=student_headers)
    assert len(r.json()) == 1
    r = await client.post(f"/api/v1/sessions/{sid}/incidents", json={"severity": "medium", "comment": "Студент разговаривал с кем-то за кадром", "observed_type": "MULTIPLE_SPEAKERS"}, headers=proctor_headers)
    assert r.status_code == 201 and r.json()["source"] == "manual" and r.json()["status"] == "NEEDS_REVIEW"
    manual_id = r.json()["id"]
    r = await client.get(f"/api/v1/proctor/sessions/{sid}", headers=proctor_headers)
    assert r.status_code == 200 and r.json()["media_count"] == 0 and len(r.json()["messages"]) == 1

    r = await client.get(f"/api/v1/sessions/{sid}/risk", headers=proctor_headers)
    assert r.json()["score"] == 0.8  # + PROCTOR_MANUAL (1): n=4 → 80
    # review: проктор подтверждает телефон, отклоняет ручной → риск снижается; изменить решение может только комиссия
    r = await client.patch(f"/api/v1/incidents/{phone_inc['id']}/review", json={"decision": "CONFIRMED", "comment": "Телефон в руках"}, headers=proctor_headers)
    assert r.status_code == 200 and r.json()["status"] == "CONFIRMED" and r.json()["last_decision"] == "CONFIRMED"
    r = await client.patch(f"/api/v1/incidents/{phone_inc['id']}/review", json={"decision": "REJECTED"}, headers=proctor_headers)
    assert r.status_code == 403
    r = await client.patch(f"/api/v1/incidents/{manual_id}/review", json={"decision": "REJECTED", "comment": "Голос из телевизора"}, headers=proctor_headers)
    assert r.status_code == 200
    r = await client.get(f"/api/v1/sessions/{sid}/risk", headers=proctor_headers)
    assert r.json()["score"] == 0.6 and r.json()["excluded_incidents"] == 1  # события отклонённого инцидента не учитываются
    r = await client.get(f"/api/v1/incidents/{phone_inc['id']}", headers=committee_headers)
    assert r.status_code == 200 and len(r.json()["reviews"]) == 1 and r.json()["student"]["full_name"]
    r = await client.patch(f"/api/v1/incidents/{phone_inc['id']}/review", json={"decision": "INCONCLUSIVE", "comment": "Комиссия: недостаточно evidence"}, headers=committee_headers)
    assert r.status_code == 200 and r.json()["status"] == "INCONCLUSIVE"
    r = await client.post(f"/api/v1/incidents/{phone_inc['id']}/escalate", json={"to": "committee", "comment": "спорно"}, headers=proctor_headers)
    assert r.status_code == 200 and r.json()["escalated_to"] == "committee"
    async with get_session_factory()() as db:
        actions = set((await db.execute(select(AuditLog.action).where(AuditLog.object_id == phone_inc["id"]))).scalars().all())
        assert {"incident.review", "incident.escalate"} <= actions  # review фиксируется в audit log (ТЗ §29)
    r = await client.get(f"/api/v1/incidents?exam_id={exam_id}&status=REJECTED", headers=teacher_headers)
    assert r.json()["total"] == 1
    r = await client.get(f"/api/v1/sessions/{sid}/timeline", headers=teacher_headers)
    kinds = {i["kind"] for i in r.json()["items"]}
    assert {"event", "incident", "review", "message", "status"} <= kinds

    # evidence: presign (fallback backend_stream в тестах), stream upload, complete, download с аудитом
    r = await client.post("/api/v1/media/presign", json={"session_id": sid, "media_kind": "evidence_video", "content_type": "video/webm", "ext": "webm", "incident_id": phone_inc["id"], "pre_seconds": 8, "post_seconds": 8, "trigger_at": utcnow().isoformat()}, headers=student_headers)
    assert r.status_code == 200, r.text
    pres = r.json()
    assert pres["upload_mode"] == "backend_stream" and pres["object_key"].startswith("tenant/") and "/session/" in pres["object_key"] and pres["retention_until"]
    media_id = pres["media_id"]
    content = b"\x1aE\xdf\xa3fake-webm-evidence"
    r = await client.post(f"/api/v1/media/{media_id}/upload", files={"file": ("clip.webm", content, "video/webm")}, headers=student_headers)
    assert r.status_code == 200 and r.json()["status"] == "VERIFIED" and r.json()["sha256"]
    # presigned-режим: complete
    r = await client.post("/api/v1/media/presign", json={"session_id": sid, "media_kind": "evidence_audio", "content_type": "audio/webm", "ext": "webm"}, headers=student_headers)
    m2 = r.json()["media_id"]
    r = await client.post(f"/api/v1/media/{m2}/complete", json={"sha256": "a" * 64, "size_bytes": 10, "duration_ms": 16000, "codec": "opus", "client_event_ids": [batch[1]["client_event_id"]]}, headers=student_headers)
    assert r.status_code == 200 and r.json()["status"] == "UPLOADED" and r.json()["incident_id"]
    assert (await client.get(f"/api/v1/media/{media_id}/download", headers=student_headers)).status_code == 403
    r = await client.get(f"/api/v1/media/{media_id}/download", headers=proctor_headers)
    assert r.status_code == 200 and r.json()["url"]
    assert (await client.get(f"/api/v1/media/{media_id}/download?mode=download", headers=proctor_headers)).status_code == 403  # нет evidence:download
    assert (await client.get(f"/api/v1/media/{media_id}/download?mode=download", headers=committee_headers)).status_code == 200
    async with get_session_factory()() as db:
        views = (await db.execute(select(AuditLog).where(AuditLog.object_id == media_id, AuditLog.action.in_(["evidence.view", "evidence.download"])))).scalars().all()
        assert len(views) == 2  # просмотр/скачивание аудируется (ТЗ §16)
    r = await client.get(f"/api/v1/incidents/{phone_inc['id']}", headers=proctor_headers)
    assert len(r.json()["media"]) == 1

    # завершение и итоговый риск
    r = await client.post(f"/api/v1/sessions/{sid}/submit", json={"confirm": True}, headers=student_headers)
    assert r.json()["status"] == "COMPLETED"
    r = await client.get(f"/api/v1/sessions/{sid}/risk/timeline", headers=teacher_headers)
    assert r.status_code == 200 and r.json()["points"]
    r = await client.get(f"/api/v1/sessions/{sid}/risk", headers=teacher_headers)
    assert r.json()["reference"] == "peak" and r.json()["risk"]["peak_score"] == 0.6
    # авто-вердикт OpenProctorAI: Σseverity = 11 > 10 → violation (ADR-022); виден сотрудникам
    assert r.json()["verdict"] == "violation" and r.json()["ai_summary"]["type_counts"] == {"PHONE_DETECTED": 2, "VOICE_ACTIVITY": 1}
    # события после завершения не принимаются
    r = await client.post(f"/api/v1/sessions/{sid}/events", json={"events": [_ev("TAB_HIDDEN", 0, 1, seq=9, source="client_browser")]}, headers=student_headers)
    assert r.status_code == 409

    # апелляция студента по подтверждённому/inconclusive инциденту → комиссия принимает → инцидент RESOLVED
    r = await client.post("/api/v1/appeals", json={"session_id": sid, "incident_id": phone_inc["id"], "reason": "Это был калькулятор, разрешённый правилами экзамена."}, headers=student_headers)
    assert r.status_code == 201, r.text
    appeal_id = r.json()["id"]
    r = await client.get(f"/api/v1/incidents/{phone_inc['id']}", headers=committee_headers)
    assert r.json()["status"] == "APPEALED"
    assert (await client.patch(f"/api/v1/appeals/{appeal_id}", json={"status": "ACCEPTED"}, headers=proctor_headers)).status_code == 403
    r = await client.patch(f"/api/v1/appeals/{appeal_id}", json={"status": "ACCEPTED", "decision_comment": "Подтверждено правилами"}, headers=committee_headers)
    assert r.status_code == 200 and r.json()["status"] == "ACCEPTED"
    r = await client.get(f"/api/v1/incidents/{phone_inc['id']}", headers=committee_headers)
    assert r.json()["status"] == "RESOLVED"
    r = await client.get(f"/api/v1/appeals/{appeal_id}", headers=student_headers)
    assert r.json()["exam_title"] == "Proctoring flow" and r.json()["incident"]["status"] == "RESOLVED"
    # принятая апелляция исключает инцидент из риска и вердикта (регрессия: раньше статус REJECTED→RESOLVED терял исключение)
    r = await client.get(f"/api/v1/sessions/{sid}/risk", headers=committee_headers)
    assert r.json()["score"] == 0.2 and r.json()["excluded_incidents"] == 2 and r.json()["verdict"] == "suspicious"  # остался голос: Σ=3 ≤ 5
    r = await client.get("/api/v1/appeals", headers=committee_headers)
    assert r.json()["total"] >= 1


@pytest.mark.asyncio
async def test_incident_merging_and_escalation(client, student2_headers, teacher_headers, proctor_headers):
    _, sid, _ = await _start_session(client, student2_headers, teacher_headers, student_email="student2@example.edu", title="Merge exam")
    batch = [_ev("TAB_HIDDEN", -60, -55, seq=1, source="client_browser"), _ev("TAB_HIDDEN", -50, -48, seq=2, source="client_browser"), _ev("FACE_MISSING", -58, -52, seq=3)]
    r = await client.post(f"/api/v1/sessions/{sid}/events", json={"events": batch}, headers=student2_headers)
    assert r.status_code == 200, r.text
    r = await client.get(f"/api/v1/sessions/{sid}/incidents", headers=proctor_headers)
    incs = r.json()
    tab = [i for i in incs if i["family"] == "browser_focus"]
    assert len(tab) == 1 and len(tab[0]["factors"]["event_types"]) == 1 and tab[0]["factors"]["event_types"]["TAB_HIDDEN"] == 2  # соседние объединены
    assert tab[0]["escalated"] is True and tab[0]["severity"] == "high" and tab[0]["base_severity"] == "medium"  # сочетание независимых сигналов
    # ещё одно событие той же family далеко по времени → новый инцидент
    r = await client.post(f"/api/v1/sessions/{sid}/events", json={"events": [_ev("FULLSCREEN_EXIT", -5, -4, seq=4, source="client_browser")]}, headers=student2_headers)
    r = await client.get(f"/api/v1/sessions/{sid}/incidents", headers=proctor_headers)
    assert len([i for i in r.json() if i["family"] == "browser_focus"]) == 2
    # ADR-022 (как в OpenProctorAI): порога качества и temporal confirmation нет — событие сразу в очереди проктора,
    # итог определяет человек (review); отступление от ТЗ §15 зафиксировано в ADR-022
    r = await client.post(f"/api/v1/sessions/{sid}/events", json={"events": [_ev("MULTIPLE_FACES", -3, -1, seq=5, conf=0.9, quality=0.1)]}, headers=student2_headers)
    assert r.json()["incidents_created"] == 1
    r = await client.get(f"/api/v1/sessions/{sid}/risk", headers=proctor_headers)
    assert any(c["signal"] == "multiple_faces" and c["severity_sum"] == 5 for c in r.json()["contributions"]) and r.json()["unconfirmed"] == []


@pytest.mark.asyncio
async def test_offline_reconnect_and_deadline(client, student_headers, teacher_headers):
    _, sid, _ = await _start_session(client, student_headers, teacher_headers, student_email="student@example.edu", title="Offline exam", offline_policy="pause", offline_grace_seconds=1)
    async with get_session_factory()() as db:
        s = (await db.execute(select(ExamSession).where(ExamSession.id == sid))).scalar_one()
        s.last_heartbeat_at = utcnow() - timedelta(seconds=120)
        db.add(s)
        await db.commit()
        stats = await session_runtime.offline_watchdog(db)
        await db.commit()
        assert stats["marked_offline"] >= 1
        s = (await db.execute(select(ExamSession).where(ExamSession.id == sid))).scalar_one()
        assert s.status == "TEMP_OFFLINE" and s.offline_since is not None
        old_deadline = s.deadline_at
        s.offline_since = utcnow() - timedelta(seconds=30)
        db.add(s)
        await db.commit()
        stats = await session_runtime.offline_watchdog(db)
        await db.commit()
        assert stats["paused"] == 1
    # reconnect через heartbeat → IN_PROGRESS, дедлайн продлён (policy pause), потеря сети — техническое событие
    r = await client.post(f"/api/v1/sessions/{sid}/heartbeat", json={"seq": 1}, headers=student_headers)
    assert r.status_code == 200 and r.json()["status"] == "IN_PROGRESS"
    async with get_session_factory()() as db:
        s = (await db.execute(select(ExamSession).where(ExamSession.id == sid))).scalar_one()
        assert s.deadline_at > old_deadline and s.reconnect_count == 1 and s.offline_seconds_total >= 30
    r = await client.get(f"/api/v1/sessions/{sid}/incidents", headers=teacher_headers)
    net = [i for i in r.json() if i["incident_type"] == "NETWORK_LOST"]
    assert all(i["is_technical"] for i in net)
    r = await client.get(f"/api/v1/sessions/{sid}/risk", headers=teacher_headers)
    assert r.json()["score"] == 0.0  # потеря сети не является нарушением (ТЗ §23)
    # автосабмит по дедлайну
    async with get_session_factory()() as db:
        s = (await db.execute(select(ExamSession).where(ExamSession.id == sid))).scalar_one()
        s.deadline_at = utcnow() - timedelta(seconds=60)
        db.add(s)
        await db.commit()
        n = await session_runtime.deadline_watchdog(db)
        await db.commit()
        assert n >= 1
        s = (await db.execute(select(ExamSession).where(ExamSession.id == sid))).scalar_one()
        assert s.status == "COMPLETED"
        exam = (await db.execute(select(Exam).where(Exam.id == s.exam_id))).scalar_one()
        assert exam.offline_policy == "pause"


@pytest.mark.asyncio
async def test_risk_preview(client, teacher_headers):
    r = await client.post("/api/v1/risk/preview", json={"profile": "strict", "events": [{"event_type": "PHONE_DETECTED", "started_at": 100, "ended_at": 103, "confidence": 0.9, "quality": 0.9}, {"event_type": "HEAD_AWAY", "started_at": 95, "ended_at": 110, "confidence": 1, "quality": 1}]}, headers=teacher_headers)
    assert r.status_code == 200, r.text
    # формула OpenProctorAI: n=2 → 40, Σseverity = 4+1 = 5 → 25 → 0.4 (medium); профиль задаёт только группировку
    assert r.json()["result"]["score"] == 0.4 and r.json()["result"]["level"] == "medium" and r.json()["incidents"] and r.json()["profile"]["id"] == "strict"
    assert [p["score"] for p in r.json()["timeline"]] == [0.2, 0.4]


@pytest.mark.asyncio
async def test_retention_and_legal_hold(client, admin_headers, student_headers, teacher_headers):
    _, sid, _ = await _start_session(client, student_headers, teacher_headers, student_email="student@example.edu", title="Retention exam")
    r = await client.post("/api/v1/media/presign", json={"session_id": sid, "media_kind": "screen_clip", "content_type": "video/webm", "ext": "webm"}, headers=student_headers)
    mid = r.json()["media_id"]
    await client.post(f"/api/v1/media/{mid}/complete", json={"sha256": "b" * 64, "size_bytes": 5}, headers=student_headers)
    async with get_session_factory()() as db:
        from app.models import MediaFile

        m = (await db.execute(select(MediaFile).where(MediaFile.id == mid))).scalar_one()
        m.retention_until = utcnow() - timedelta(days=1)
        db.add(m)
        await db.commit()
    r = await client.post(f"/api/v1/media/{mid}/legal-hold", json={"legal_hold": True, "reason": "спор"}, headers=admin_headers)
    assert r.status_code == 200 and r.json()["legal_hold"] is True
    r = await client.post("/api/v1/media/retention/apply", headers=admin_headers)
    assert r.status_code == 200 and r.json()["skipped_legal_hold"] >= 1
    await client.post(f"/api/v1/media/{mid}/legal-hold", json={"legal_hold": False}, headers=admin_headers)
    r = await client.post("/api/v1/media/retention/apply", headers=admin_headers)
    assert r.json()["deleted"] >= 1
    r = await client.get(f"/api/v1/media/{mid}", headers=admin_headers)
    assert r.json()["status"] == "DELETED"

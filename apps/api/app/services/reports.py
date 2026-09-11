"""Отчёты и экспорт (ТЗ §8, §17 Reporting, §37): сборка данных из БД → чистые функции proctoring_reporting.

Студент видит только свой отчёт без evidence и факторов risk (ТЗ §4, §22: раздельные права на результаты и evidence).
Экспорт аудируется (reports.export); файлы экспорта хранятся в MinIO bucket exports с retention (ТЗ §21).
"""

from __future__ import annotations

import hashlib
import statistics
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from ..api.deps import CurrentUser
from ..core.audit import write_audit
from ..core.config import settings
from ..core.errors import Forbidden, NotFound, ValidationFailed
from ..core.rbac import Perm
from ..core.states import MediaStatus, SessionStatus
from ..core.storage import storage
from ..core.time import iso, utcnow
from ..models.auth import Group, GroupMember, User
from ..models.exam import Course, Exam, ExamAssignment, ExamSession, IdentityCheck, Question, StudentAnswer
from ..models.proctoring import Incident, MediaFile, ProctoringEvent, RiskSnapshot, SessionRisk
from . import exams as exam_service
from . import sessions as session_service
from .media import EVIDENCE_KINDS, _retention_days

CONTENT_TYPES = {"json": "application/json", "html": "text/html; charset=utf-8", "csv": "text/csv; charset=utf-8", "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"}
SESSION_COLUMNS = ["session_id", "student", "student_id", "group", "attempt_no", "status", "score", "max_score", "percent", "risk_score", "risk_level", "verdict", "verdict_override", "override_reason", "total_severity", "incidents", "confirmed_incidents", "grading_status", "completed_at"]
VERDICT_KEYS = ("verdict", "verdict_override", "override_reason", "override_at", "ai_summary")


def _enum(v: Any) -> Any:
    return v.value if hasattr(v, "value") else v


def _incident_dict(i: Incident, evidence_ids: list[str]) -> dict[str, Any]:
    return {
        "id": i.id, "session_id": i.session_id, "incident_type": i.incident_type, "family": i.family, "severity": i.severity, "status": _enum(i.status), "is_technical": i.is_technical,
        "started_at": iso(i.started_at), "ended_at": iso(i.ended_at), "summary": i.summary, "source": i.source, "last_decision": i.last_decision, "escalated": i.escalated,
        "factors": i.factors, "risk_contribution": i.risk_contribution, "max_confidence": i.max_confidence, "mean_quality": i.mean_quality, "evidence_ids": evidence_ids,
        "reviews": [{"reviewer_id": r.reviewer_id, "reviewer_role": r.reviewer_role, "decision": r.decision, "comment": r.comment, "created_at": iso(r.created_at)} for r in i.reviews],
    }


async def _incidents_for(db: AsyncSession, *, session_id: str | None = None, exam_id: str | None = None) -> list[dict[str, Any]]:
    stmt = select(Incident).options(selectinload(Incident.reviews))
    stmt = stmt.where(Incident.session_id == session_id) if session_id else stmt.where(Incident.exam_id == exam_id)
    rows = (await db.execute(stmt.order_by(Incident.started_at))).scalars().all()
    ids = [i.id for i in rows]
    ev: dict[str, list[str]] = {}
    if ids:
        for mid, iid in (await db.execute(select(MediaFile.id, MediaFile.incident_id).where(MediaFile.incident_id.in_(ids), MediaFile.deleted_at.is_(None)))).all():
            ev.setdefault(iid, []).append(mid)
    return [_incident_dict(i, ev.get(i.id, [])) for i in rows]


async def _student_dict(db: AsyncSession, user_id: str) -> dict[str, Any]:
    u = (await db.execute(select(User).where(User.id == user_id))).scalar_one()
    groups = (await db.execute(select(Group.code).join(GroupMember, GroupMember.group_id == Group.id).where(GroupMember.user_id == u.id))).scalars().all()
    return {"id": u.id, "full_name": u.full_name, "student_id": u.student_id, "email": u.email, "groups": list(groups)}


async def _exam_dict(db: AsyncSession, exam: Exam) -> dict[str, Any]:
    course = (await db.execute(select(Course).where(Course.id == exam.course_id))).scalar_one_or_none() if exam.course_id else None
    return {"id": exam.id, "title": exam.title, "status": _enum(exam.status), "proctoring_mode": _enum(exam.proctoring_mode), "duration_minutes": exam.duration_minutes, "pass_score_percent": exam.pass_score_percent, "course": ({"id": course.id, "code": course.code, "title": course.title} if course else None), "window_start": iso(exam.window_start), "window_end": iso(exam.window_end), "max_score": exam_service.exam_max_score(exam)}


async def _answers(db: AsyncSession, session: ExamSession) -> list[dict[str, Any]]:
    order = {q["question_id"]: q for q in (session.question_order or [])}
    rows = (await db.execute(select(StudentAnswer, Question).join(Question, Question.id == StudentAnswer.question_id).where(StudentAnswer.session_id == session.id))).all()
    seen = set()
    out = []
    for a, q in rows:
        seen.add(q.id)
        out.append({"question_id": q.id, "order": order.get(q.id, {}).get("position"), "text": q.text, "question_type": _enum(q.question_type), "max_points": a.max_points, "auto_score": a.auto_score, "manual_score": a.manual_score, "grading_status": _enum(a.grading_status), "grader_comment": a.grader_comment, "answer": a.answer})
    for qid, item in order.items():
        if qid not in seen:
            out.append({"question_id": qid, "order": item.get("position"), "text": "", "max_points": item.get("points"), "answer": None, "grading_status": "NOT_GRADED"})
    return out


async def session_report_data(db: AsyncSession, user: CurrentUser, session_id: str) -> dict[str, Any]:
    session = await session_service.get_session(db, session_id)
    if session.organization_id != user.organization_id:
        raise NotFound("Сессия не найдена")
    is_owner = session.user_id == user.id
    staff = user.has(Perm.REPORTS_READ)
    if not is_owner and not staff:
        raise Forbidden("Нет доступа к отчёту")
    student_view = is_owner and not staff
    exam = (await db.execute(select(Exam).options(*exam_service.EXAM_LOAD).where(Exam.id == session.exam_id))).scalar_one()
    s = {k: getattr(session, k) for k in ("id", "attempt_no", "started_at", "submitted_at", "completed_at", "terminated_at", "termination_reason", "offline_seconds_total", "reconnect_count", "results_released_at", "score", "max_score", "risk_score", "risk_level", "technical_score", "policy_version", "ai_profile_version", "consent_version", "model_versions", *VERDICT_KEYS)}
    s.update({"status": _enum(session.status), "identity_status": _enum(session.identity_status), "grading_status": _enum(session.grading_status), "annulled": session.annulled})
    for k in ("started_at", "submitted_at", "completed_at", "terminated_at", "results_released_at", "override_at"):
        s[k] = iso(s[k])
    answers = await _answers(db, session)
    if student_view:
        res = await session_service.results(db, user, session)
        if not res["visible"]:
            s["score"], answers = None, []
    incidents = await _incidents_for(db, session_id=session.id)
    events = (await db.execute(select(ProctoringEvent).where(ProctoringEvent.session_id == session.id, ProctoringEvent.is_technical.is_(True)).order_by(ProctoringEvent.started_at))).scalars().all()
    checks = (await db.execute(select(IdentityCheck).where(IdentityCheck.session_id == session.id).order_by(IdentityCheck.created_at))).scalars().all()
    sr = (await db.execute(select(SessionRisk).where(SessionRisk.session_id == session.id))).scalar_one_or_none()
    snaps = (await db.execute(select(RiskSnapshot).where(RiskSnapshot.session_id == session.id).order_by(RiskSnapshot.at).limit(2000))).scalars().all()
    media = (await db.execute(select(MediaFile).where(MediaFile.session_id == session.id, MediaFile.media_kind.in_(EVIDENCE_KINDS), MediaFile.deleted_at.is_(None)).order_by(MediaFile.created_at))).scalars().all()
    if student_view:
        s["risk_score"], s["risk_level"], s["technical_score"] = None, None, None
        for k in VERDICT_KEYS:  # студенту — только annulled (ADR-022)
            s[k] = None
    return {
        "generated_at": iso(utcnow()), "options": {"include_evidence": not student_view, "include_factors": not student_view},
        "session": s, "exam": await _exam_dict(db, exam), "student": await _student_dict(db, session.user_id), "answers": answers,
        "incidents": incidents if not student_view else [{**i, "factors": None, "reviews": [{"decision": r["decision"], "created_at": r["created_at"]} for r in i["reviews"]]} for i in incidents],
        "events": [{"id": e.id, "event_type": e.event_type, "started_at": iso(e.started_at), "ended_at": iso(e.ended_at), "severity": e.severity, "detector": e.detector, "is_technical": e.is_technical} for e in events],
        "identity_checks": [{"check_type": c.check_type, "result": c.result, "confidence": c.confidence, "quality_score": c.quality_score, "model_version": c.model_version, "created_at": iso(c.created_at), "reason": c.reason} for c in checks],
        "session_risk": ({"peak_score": sr.peak_score, "top_factors": sr.top_factors, "confirmed_incidents": sr.confirmed_incidents, "rejected_incidents": sr.rejected_incidents, "rule_version": sr.rule_version} if sr and not student_view else None),
        "risk_timeline": [] if student_view else [{"at": iso(p.at), "score": p.score, "raw_score": p.raw_score, "level": p.level, "technical_score": p.technical_score} for p in snaps],
        "evidence": [{"id": m.id, "media_kind": m.media_kind, "sha256": m.sha256, "duration_ms": m.duration_ms, "status": _enum(m.status), "incident_id": m.incident_id, "size_bytes": m.size_bytes, "started_at": iso(m.started_at), "retention_until": iso(m.retention_until)} for m in media],
    }


async def session_report(db: AsyncSession, user: CurrentUser, session_id: str) -> dict[str, Any]:
    from proctoring_reporting import session_report as build

    return build(await session_report_data(db, user, session_id))


async def _exam_sessions_rows(db: AsyncSession, exam: Exam) -> list[dict[str, Any]]:
    rows = (await db.execute(select(ExamSession, User).join(User, User.id == ExamSession.user_id).where(ExamSession.exam_id == exam.id).order_by(User.full_name, ExamSession.attempt_no))).all()
    counts: dict[str, tuple[int, int]] = {}
    inc_rows = (await db.execute(select(Incident.session_id, Incident.status).where(Incident.exam_id == exam.id, Incident.is_technical.is_(False)))).all()
    for sid, st in inc_rows:
        t, c = counts.get(sid, (0, 0))
        counts[sid] = (t + 1, c + (1 if _enum(st) == "CONFIRMED" else 0))
    groups: dict[str, str] = {}
    for uid, code in (await db.execute(select(GroupMember.user_id, Group.code).join(Group, Group.id == GroupMember.group_id).where(GroupMember.user_id.in_([u.id for _, u in rows] or ["-"])))).all():
        groups.setdefault(uid, code)
    out = []
    for s, u in rows:
        t, c = counts.get(s.id, (0, 0))
        out.append({
            "id": s.id, "user_id": u.id, "student": u.full_name, "student_id": u.student_id, "group": groups.get(u.id), "attempt_no": s.attempt_no, "status": _enum(s.status), "score": s.score, "max_score": s.max_score,
            "risk_score": s.risk_score, "risk_level": s.risk_level, "incidents": t, "confirmed_incidents": c, "grading_status": _enum(s.grading_status), "completed_at": iso(s.completed_at),
            "verdict": s.verdict, "verdict_override": s.verdict_override, "override_reason": s.override_reason, "override_at": iso(s.override_at), "total_severity": (s.ai_summary or {}).get("total_severity"),
        })
    return out


def _pearson(xs: list[float], ys: list[float]) -> float | None:
    if len(xs) < 3 or len(set(xs)) < 2 or len(set(ys)) < 2:
        return None
    mx, my = statistics.mean(xs), statistics.mean(ys)
    num = sum((x - mx) * (y - my) for x, y in zip(xs, ys, strict=True))
    den = (sum((x - mx) ** 2 for x in xs) * sum((y - my) ** 2 for y in ys)) ** 0.5
    return round(num / den, 4) if den else None


async def question_quality(db: AsyncSession, user: CurrentUser, exam_id: str) -> list[dict[str, Any]]:
    """Качество вопросов (ТЗ §8): попытки, средняя доля балла (индекс трудности), дискриминативность (корреляция с итогом)."""
    exam = await exam_service.get_exam(db, user, exam_id)
    completed = (await db.execute(select(ExamSession).where(ExamSession.exam_id == exam.id, ExamSession.status == SessionStatus.COMPLETED))).scalars().all()
    totals = {s.id: (s.score / s.max_score) for s in completed if s.score is not None and s.max_score}
    rows = (await db.execute(select(StudentAnswer, Question).join(Question, Question.id == StudentAnswer.question_id).where(StudentAnswer.session_id.in_(list(totals) or ["-"])))).all()
    per_q: dict[str, dict[str, Any]] = {}
    for a, q in rows:
        score = a.manual_score if a.manual_score is not None else a.auto_score
        d = per_q.setdefault(q.id, {"question_id": q.id, "text": q.text[:160], "question_type": _enum(q.question_type), "ratios": [], "totals": []})
        if score is not None and a.max_points:
            d["ratios"].append(score / a.max_points)
            d["totals"].append(totals[a.session_id])
    out = []
    for qid, d in per_q.items():
        mean = round(statistics.mean(d["ratios"]), 4) if d["ratios"] else None
        out.append({"question_id": qid, "text": d["text"], "question_type": d["question_type"], "attempts": len(d["ratios"]), "mean_ratio": mean, "difficulty_index": mean, "discrimination": _pearson(d["ratios"], d["totals"]), "flag": ("too_easy" if mean is not None and mean > 0.9 else "too_hard" if mean is not None and mean < 0.2 else None)})
    return out


async def exam_report_data(db: AsyncSession, user: CurrentUser, exam_id: str) -> dict[str, Any]:
    exam = await exam_service.get_exam(db, user, exam_id)
    assigned = set((await db.execute(select(ExamAssignment.user_id).where(ExamAssignment.exam_id == exam.id, ExamAssignment.is_active.is_(True), ExamAssignment.user_id.is_not(None)))).scalars().all())
    group_ids = (await db.execute(select(ExamAssignment.group_id).where(ExamAssignment.exam_id == exam.id, ExamAssignment.is_active.is_(True), ExamAssignment.group_id.is_not(None)))).scalars().all()
    if group_ids:
        assigned |= set((await db.execute(select(GroupMember.user_id).where(GroupMember.group_id.in_(list(group_ids))))).scalars().all())
    return {"generated_at": iso(utcnow()), "exam": await _exam_dict(db, exam), "sessions": await _exam_sessions_rows(db, exam), "incidents": await _incidents_for(db, exam_id=exam.id), "questions": await question_quality(db, user, exam.id), "assigned_count": len(assigned)}


async def exam_report(db: AsyncSession, user: CurrentUser, exam_id: str) -> dict[str, Any]:
    from proctoring_reporting import exam_report as build

    return build(await exam_report_data(db, user, exam_id))


async def research_report(db: AsyncSession, user: CurrentUser, exam_id: str) -> dict[str, Any]:
    from proctoring_reporting import research_metrics

    exam = await exam_service.get_exam(db, user, exam_id)
    session_ids = (await db.execute(select(ExamSession.id).where(ExamSession.exam_id == exam.id))).scalars().all()
    snaps = (await db.execute(select(RiskSnapshot.raw_score, RiskSnapshot.score).where(RiskSnapshot.session_id.in_(list(session_ids) or ["-"])))).all()
    data = {"exam_id": exam.id, "generated_at": iso(utcnow()), "sessions_total": len(session_ids), "incidents": await _incidents_for(db, exam_id=exam.id), "snapshots": [{"raw_score": r, "score": s} for r, s in snaps]}
    return research_metrics(data)


# ------------------------------------------------------------------ export
def render_session_export(report: dict[str, Any], fmt: str) -> bytes:
    from proctoring_reporting import to_html, to_json

    if fmt == "html":
        return to_html(report, title=f"Отчёт по сессии {report['session'].get('id')}").encode("utf-8")
    return to_json(report).encode("utf-8")


def render_exam_export(report: dict[str, Any], fmt: str) -> bytes:
    from proctoring_reporting import to_csv, to_json, to_xlsx

    if fmt == "csv":
        return to_csv(report["sessions"], columns=SESSION_COLUMNS).encode("utf-8-sig")
    if fmt == "xlsx":
        inc_rows = [{"incident_type": k, **v} for k, v in report["incidents"]["by_type"].items()]
        summary = [{"metric": k, "value": v} for k, v in {**report["participants"], **{f"score_{k}": v for k, v in report["scores"].items() if k != "distribution"}}.items()]
        return to_xlsx({"Sessions": report["sessions"], "Incidents": inc_rows, "Questions": report["questions"], "Summary": summary})
    return to_json(report).encode("utf-8")


async def store_export(db: AsyncSession, user: CurrentUser, *, content: bytes, fmt: str, kind: str, object_id: str, exam_id: str | None, session_id: str | None) -> dict[str, Any] | None:
    """Сохраняет экспорт в MinIO (bucket exports) как MediaFile(kind=export) и возвращает presigned URL; None — если хранилище недоступно."""
    if settings.is_test or not await storage.healthy():
        return None
    now = utcnow()
    media = MediaFile(organization_id=user.organization_id, exam_id=exam_id, session_id=session_id, owner_id=user.id, media_kind="export", bucket=settings.minio_bucket_exports, object_key="", content_type=CONTENT_TYPES[fmt], size_bytes=len(content), sha256=hashlib.sha256(content).hexdigest(), sha256_verified=True, status=MediaStatus.VERIFIED, uploaded_at=now, meta={"report": kind, "object_id": object_id, "format": fmt})
    db.add(media)
    await db.flush()
    media.object_key = f"tenant/{user.organization_id}/exports/{now:%Y}/{now:%m}/{now:%d}/{kind}-{object_id}-{media.id}.{fmt}"
    from datetime import timedelta

    media.retention_until = now + timedelta(days=await _retention_days(db, user.organization_id, "export", None))
    try:
        await storage.put_bytes(media.bucket, media.object_key, content, content_type=media.content_type or "application/octet-stream")
        url = await storage.presign_get(media.bucket, media.object_key, filename=f"{kind}-{object_id}.{fmt}")
    except Exception:  # noqa: BLE001 — хранилище недоступно: отдаём файл напрямую
        await db.delete(media)
        return None
    db.add(media)
    return {"media_id": media.id, "url": url, "expires_in": settings.presign_download_ttl_seconds, "filename": f"{kind}-{object_id}.{fmt}", "content_type": media.content_type, "size_bytes": len(content), "sha256": media.sha256}


async def audit_export(db: AsyncSession, user: CurrentUser, *, kind: str, object_id: str, fmt: str, size: int, stored: bool) -> None:
    await write_audit(db, action="reports.export", object_type=f"{kind}_report", object_id=object_id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, details={"format": fmt, "size_bytes": size, "stored": stored}, ip=user.ip, user_agent=user.user_agent)


def check_format(fmt: str, allowed: tuple[str, ...]) -> str:
    if fmt not in allowed:
        raise ValidationFailed(f"Формат должен быть одним из: {', '.join(allowed)}")
    return fmt

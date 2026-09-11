"""Отчёт по сессии и по экзамену (ТЗ §8): человек принимает решение — AI-сигналы показываются с объяснением."""

from __future__ import annotations

import statistics
from collections import Counter
from typing import Any

ACADEMIC_DECISIONS = ("CONFIRMED", "REJECTED", "INCONCLUSIVE")
VERDICTS = ("passed", "failed", "suspicious", "warning", "violation")  # авто-вердикт OpenProctorAI (ADR-022)
OVERRIDES = ("passed", "annulled")  # решение человека


def _verdict(s: dict[str, Any], *, include_factors: bool) -> dict[str, Any]:
    """Авто-вердикт и решение человека; в студенческом представлении — только факт аннулирования."""
    annulled = bool(s.get("annulled")) or s.get("verdict_override") == "annulled"
    if not include_factors:
        return {"annulled": annulled}
    summary = s.get("ai_summary") or {}
    return {
        "verdict": s.get("verdict"), "verdict_override": s.get("verdict_override"), "final": s.get("verdict_override") or s.get("verdict"), "annulled": annulled,
        "override_reason": s.get("override_reason"), "override_at": s.get("override_at"), "total_violations": summary.get("total_violations"), "total_severity": summary.get("total_severity"),
        "type_counts": summary.get("type_counts"), "analysis_version": summary.get("analysis_version"),
    }


def _num(v: Any) -> float | None:
    try:
        return None if v is None else float(v)
    except (TypeError, ValueError):
        return None


def _pct(score: float | None, max_score: float | None) -> float | None:
    if score is None or not max_score:
        return None
    return round(score / max_score * 100, 2)


def _question_row(a: dict[str, Any]) -> dict[str, Any]:
    auto, manual, mx = _num(a.get("auto_score")), _num(a.get("manual_score")), _num(a.get("max_points")) or 0.0
    score = manual if manual is not None else auto
    return {
        "question_id": a.get("question_id"), "order": a.get("order"), "text": (a.get("text") or "")[:300], "question_type": a.get("question_type"),
        "max_points": mx, "auto_score": auto, "manual_score": manual, "score": score, "ratio": (round(score / mx, 4) if score is not None and mx else None),
        "grading_status": a.get("grading_status"), "grader_comment": a.get("grader_comment"), "answered": a.get("answer") not in (None, {}, []),
    }


def _incident_row(i: dict[str, Any], *, include_factors: bool) -> dict[str, Any]:
    reviews = [{"reviewer_id": r.get("reviewer_id"), "reviewer_role": r.get("reviewer_role"), "decision": r.get("decision"), "comment": r.get("comment"), "created_at": r.get("created_at")} for r in i.get("reviews") or []]
    row = {
        "id": i.get("id"), "incident_type": i.get("incident_type"), "family": i.get("family"), "severity": i.get("severity"), "status": i.get("status"),
        "started_at": i.get("started_at"), "ended_at": i.get("ended_at"), "summary": i.get("summary"), "source": i.get("source"),
        "decision": i.get("last_decision") or (reviews[-1]["decision"] if reviews else None), "reviews": reviews, "escalated": bool(i.get("escalated")),
        "evidence_count": len(i.get("evidence_ids") or []),
    }
    if include_factors:
        row.update({"factors": i.get("factors"), "risk_contribution": _num(i.get("risk_contribution")), "max_confidence": _num(i.get("max_confidence")), "mean_quality": _num(i.get("mean_quality"))})
    return row


def session_report(data: dict[str, Any]) -> dict[str, Any]:
    """Отчёт по сессии: студент, экзамен, попытка, статус, баллы, identity, инциденты (academic) с решениями,
    технические события отдельно, risk timeline, evidence list, версии policy/AI profile/model."""
    s = data.get("session") or {}
    opts = data.get("options") or {}
    include_evidence = bool(opts.get("include_evidence", True))
    include_factors = bool(opts.get("include_factors", True))
    exam = data.get("exam") or {}
    questions = [_question_row(a) for a in data.get("answers") or []]
    questions.sort(key=lambda q: (q["order"] is None, q["order"] or 0))
    score, max_score = _num(s.get("score")), _num(s.get("max_score"))
    if score is None and questions and any(q["score"] is not None for q in questions):
        score = round(sum(q["score"] or 0.0 for q in questions), 4)
    if max_score is None and questions:
        max_score = round(sum(q["max_points"] for q in questions), 4)
    percent = _pct(score, max_score)
    pass_pct = _num(exam.get("pass_score_percent"))
    incidents = data.get("incidents") or []
    academic = [_incident_row(i, include_factors=include_factors) for i in incidents if not i.get("is_technical")]
    technical_inc = [_incident_row(i, include_factors=False) for i in incidents if i.get("is_technical")]
    events = data.get("events") or []
    technical_events = [{"id": e.get("id"), "event_type": e.get("event_type"), "started_at": e.get("started_at"), "ended_at": e.get("ended_at"), "severity": e.get("severity"), "detector": e.get("detector")} for e in events if e.get("is_technical")]
    by_status = Counter(i["status"] for i in academic)
    by_type = Counter(i["incident_type"] for i in academic)
    timeline = [{"at": t.get("at"), "score": _num(t.get("score")), "raw_score": _num(t.get("raw_score")), "level": t.get("level"), "technical_score": _num(t.get("technical_score"))} for t in data.get("risk_timeline") or []]
    report: dict[str, Any] = {
        "report_type": "session", "generated_at": data.get("generated_at"),
        "student": data.get("student") or {},
        "exam": {"id": exam.get("id"), "title": exam.get("title"), "proctoring_mode": exam.get("proctoring_mode"), "duration_minutes": exam.get("duration_minutes"), "pass_score_percent": pass_pct, "course": exam.get("course")},
        "session": {
            "id": s.get("id"), "attempt_no": s.get("attempt_no"), "status": s.get("status"), "started_at": s.get("started_at"), "submitted_at": s.get("submitted_at"),
            "completed_at": s.get("completed_at"), "terminated_at": s.get("terminated_at"), "termination_reason": s.get("termination_reason"), "identity_status": s.get("identity_status"),
            "grading_status": s.get("grading_status"), "offline_seconds_total": s.get("offline_seconds_total"), "reconnect_count": s.get("reconnect_count"), "results_released_at": s.get("results_released_at"),
        },
        "score": {"score": score, "max_score": max_score, "percent": percent, "passed": (False if _verdict(s, include_factors=False)["annulled"] else None if percent is None or pass_pct is None else percent >= pass_pct), "answered": sum(1 for q in questions if q["answered"]), "questions_total": len(questions)},
        "verdict": _verdict(s, include_factors=include_factors),
        "questions": questions,
        "identity_checks": [{"check_type": c.get("check_type"), "result": c.get("result"), "confidence": _num(c.get("confidence")), "quality_score": _num(c.get("quality_score")), "model_version": c.get("model_version"), "created_at": c.get("created_at"), "reason": c.get("reason")} for c in data.get("identity_checks") or []],
        "risk": {"score": _num(s.get("risk_score")), "level": s.get("risk_level"), "technical_score": _num(s.get("technical_score")), "peak_score": _num((data.get("session_risk") or {}).get("peak_score")), "top_factors": (data.get("session_risk") or {}).get("top_factors") if include_factors else None, "confirmed_incidents": (data.get("session_risk") or {}).get("confirmed_incidents"), "rejected_incidents": (data.get("session_risk") or {}).get("rejected_incidents")},
        "incidents": academic,
        "incident_summary": {"total": len(academic), "by_status": dict(by_status), "by_type": dict(by_type), "confirmed": by_status.get("CONFIRMED", 0), "rejected": by_status.get("REJECTED", 0), "pending_review": sum(v for k, v in by_status.items() if k in ("NEW", "AUTO_GROUPED", "NEEDS_REVIEW", "APPEALED"))},
        "technical": {"incidents": technical_inc, "events": technical_events, "count": len(technical_inc) + len(technical_events)},
        "risk_timeline": timeline,
        "versions": {"policy_version": s.get("policy_version"), "ai_profile_version": s.get("ai_profile_version"), "model_versions": s.get("model_versions") or {}, "consent_version": s.get("consent_version"), "rule_version": (data.get("session_risk") or {}).get("rule_version")},
        "notes": ["Единичный AI-сигнал не является доказанным нарушением; решение принимает человек (ТЗ §1, §15)."],
    }
    if include_evidence:
        report["evidence"] = [{"id": m.get("id"), "kind": m.get("media_kind") or m.get("kind"), "sha256": m.get("sha256"), "duration_ms": m.get("duration_ms"), "status": m.get("status"), "incident_id": m.get("incident_id"), "size_bytes": m.get("size_bytes"), "started_at": m.get("started_at"), "retention_until": m.get("retention_until")} for m in data.get("evidence") or []]
    return report


def exam_report(data: dict[str, Any]) -> dict[str, Any]:
    """Отчёт по экзамену: участники, завершившие, распределение баллов, среднее/медиана, доля прошедших,
    инциденты по типам и решениям, распределение risk, качество вопросов."""
    exam = data.get("exam") or {}
    sessions = data.get("sessions") or []
    completed = [s for s in sessions if s.get("status") == "COMPLETED"]
    percents = [p for s in completed if (p := _pct(_num(s.get("score")), _num(s.get("max_score")))) is not None]
    buckets = [0] * 10
    for p in percents:
        buckets[min(9, int(p // 10))] += 1
    pass_pct = _num(exam.get("pass_score_percent"))
    pass_rate = round(sum(1 for p in percents if p >= pass_pct) / len(percents), 4) if percents and pass_pct is not None else None
    risk_dist: Counter[str] = Counter(str(s.get("risk_level") or "low") for s in sessions)
    verdict_dist: Counter[str] = Counter(str(s.get("verdict_override") or s.get("verdict")) for s in sessions if s.get("verdict_override") or s.get("verdict"))
    incidents = [i for i in data.get("incidents") or [] if not i.get("is_technical")]
    by_type: dict[str, Counter[str]] = {}
    for i in incidents:
        by_type.setdefault(str(i.get("incident_type")), Counter())[str(i.get("status"))] += 1
    decisions = Counter(str(i.get("status")) for i in incidents)
    participants = {s.get("user_id") for s in sessions if s.get("user_id")}
    questions = []
    for q in data.get("questions") or []:
        ratio = _num(q.get("mean_ratio"))
        questions.append({"question_id": q.get("question_id"), "text": (q.get("text") or "")[:160], "question_type": q.get("question_type"), "attempts": int(q.get("attempts") or 0), "mean_ratio": ratio, "difficulty_index": ratio, "discrimination": _num(q.get("discrimination")), "flag": ("too_easy" if ratio is not None and ratio > 0.9 else "too_hard" if ratio is not None and ratio < 0.2 else None)})
    return {
        "report_type": "exam", "generated_at": data.get("generated_at"),
        "exam": {"id": exam.get("id"), "title": exam.get("title"), "status": exam.get("status"), "proctoring_mode": exam.get("proctoring_mode"), "pass_score_percent": pass_pct, "max_score": _num(exam.get("max_score")), "course": exam.get("course"), "window_start": exam.get("window_start"), "window_end": exam.get("window_end")},
        "participants": {"assigned": int(data.get("assigned_count") or len(participants)), "started": len(participants), "sessions_total": len(sessions), "completed": len(completed), "terminated": sum(1 for s in sessions if s.get("status") == "TERMINATED"), "in_progress": sum(1 for s in sessions if s.get("status") in ("IN_PROGRESS", "TEMP_OFFLINE")), "completion_rate": (round(len(completed) / len(participants), 4) if participants else None)},
        "scores": {"mean": round(statistics.mean(percents), 2) if percents else None, "median": round(statistics.median(percents), 2) if percents else None, "min": round(min(percents), 2) if percents else None, "max": round(max(percents), 2) if percents else None, "stdev": round(statistics.pstdev(percents), 2) if len(percents) > 1 else None, "pass_rate": pass_rate, "distribution": [{"bucket": f"{i * 10}-{i * 10 + 10}", "count": c} for i, c in enumerate(buckets)]},
        "incidents": {"total": len(incidents), "by_type": {k: dict(v) for k, v in by_type.items()}, "by_decision": dict(decisions), "confirmed": decisions.get("CONFIRMED", 0), "rejected": decisions.get("REJECTED", 0), "sessions_with_incidents": len({i.get("session_id") for i in incidents})},
        "risk_distribution": {k: risk_dist.get(k, 0) for k in ("low", "medium", "high")},
        # итог по сессии: решение человека (passed|annulled), иначе авто-вердикт
        "verdict_distribution": {k: verdict_dist.get(k, 0) for k in dict.fromkeys((*VERDICTS, *OVERRIDES))},
        "sessions": [{"session_id": s.get("id"), "user_id": s.get("user_id"), "student": s.get("student"), "student_id": s.get("student_id"), "group": s.get("group"), "attempt_no": s.get("attempt_no"), "status": s.get("status"), "score": _num(s.get("score")), "max_score": _num(s.get("max_score")), "percent": _pct(_num(s.get("score")), _num(s.get("max_score"))), "risk_score": _num(s.get("risk_score")), "risk_level": s.get("risk_level"), "verdict": s.get("verdict"), "verdict_override": s.get("verdict_override"), "override_reason": s.get("override_reason"), "total_severity": _num(s.get("total_severity")), "incidents": int(s.get("incidents") or 0), "confirmed_incidents": int(s.get("confirmed_incidents") or 0), "grading_status": s.get("grading_status"), "completed_at": s.get("completed_at")} for s in sessions],
        "questions": questions,
    }

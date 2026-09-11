"""Логика OpenProctorAI 1:1 (ADR-022): severity нарушений, формула риска count/severity, авто-вердикт.

Чистые функции без БД — их используют ``services/risk.py``, ``services/incidents.py``, ``services/verdict.py``
и unit-тесты. Источник: OpenProctorAI ``backend/app/api/endpoints/proctoring.py::calculate_severity``,
``exam_sessions.py`` (risk_score дашборда) и ``services/ai_analyzer.py::ExamAnalyzer``.

Отступления от ТЗ (§15 R(t), §1/§5 авто-вердикт) — решение пользователя, зафиксировано в ADR-022. Сохраняется
human-in-the-loop: вердикт — вспомогательная оценка, итог («Засчитать»/«Аннулировать») ставит человек.
"""

from __future__ import annotations

from collections import Counter
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any

ANALYSIS_VERSION = "openproctor-2.0"  # ai_summary.analysis_version (OpenProctorAI ExamAnalyzer "2.0")
RISK_PROFILE_VERSION = "openproctor-risk-2.0"  # вместо версии профиля R(t) в session_risk/risk_snapshots
RULE_VERSION = "openproctor-severity-1"  # версия таблицы SEVERITY_BY_EVENT

# calculate_severity OpenProctorAI → каталог событий Proctor (packages/contracts/events.json)
SEVERITY_BY_EVENT: dict[str, int] = {
    "PHONE_DETECTED": 4,  # phone_detected
    "BOOK_PAPER_DETECTED": 3,  # book_detected; клиент шлёт книгу как op_type=object_detected → 1 (см. severity_for)
    "SECOND_DEVICE_DETECTED": 3,  # laptop_detected
    "MULTIPLE_FACES": 5,  # multiple_faces
    "IDENTITY_MISMATCH": 5,  # face_substitution
    "FACE_MISSING": 4,  # face_missing
    "GAZE_AWAY": 1,  # gaze_away
    "HEAD_AWAY": 1,  # gaze_away (отведение головы в OpenProctorAI — тот же тип)
    "VOICE_ACTIVITY": 3,  # voice_detected
    "TAB_HIDDEN": 2,  # tab_switch
    "WINDOW_BLUR": 2,  # tab_switch (потеря фокуса)
}
DEFAULT_SEVERITY = 1  # mapping.get(v_type, 1)
OBJECT_DETECTED_SEVERITY = 1  # object_detected (книга/прочий предмет из COCO-SSD)

COUNT_WEIGHT = 20  # risk_from_count = min(100, n * 20)
SEVERITY_WEIGHT = 5  # risk_from_severity = min(100, int(total_severity * 5))
LEVEL_HIGH = 0.6  # пороги дашборда OpenProctorAI (DashboardModule: ≥60 — high)
LEVEL_MEDIUM = 0.3

SUSPICIOUS_THRESHOLD = 5  # ai_analyzer.SUSPICIOUS_THRESHOLD
VIOLATION_THRESHOLD = 10  # ai_analyzer.VIOLATION_THRESHOLD
DEFAULT_PASS_MARK = 70.0  # OpenProctorAI: жёстко 70 %; в Proctor — exam.pass_score_percent, если задан (допущение ADR-022)
VERDICTS = ("passed", "failed", "suspicious", "warning", "violation")
OVERRIDE_ACTIONS = ("passed", "annulled")


def severity_for(event_type: str, payload: Mapping[str, Any] | None = None, *, is_technical: bool = False) -> int:
    """severity_score события, вычисляемый сервером (значению клиента не доверяем). Технические события — 0 (ТЗ §23)."""
    if is_technical:
        return 0
    if event_type == "BOOK_PAPER_DETECTED" and (payload or {}).get("op_type") == "object_detected":
        return OBJECT_DETECTED_SEVERITY
    return SEVERITY_BY_EVENT.get(event_type, DEFAULT_SEVERITY)


def risk_score_100(n: int, total_severity: float) -> int:
    """risk_score дашборда OpenProctorAI (0..100): max(min(100, n·20), min(100, int(Σseverity·5)))."""
    if n <= 0 and total_severity <= 0:
        return 0
    return max(min(100, n * COUNT_WEIGHT), min(100, int(total_severity * SEVERITY_WEIGHT)))


def risk_level(score: float) -> str:
    """Уровень по нормированному score 0..1 (словарь low/medium/high как в session_risk)."""
    if score >= LEVEL_HIGH:
        return "high"
    if score >= LEVEL_MEDIUM:
        return "medium"
    return "low"


@dataclass(frozen=True)
class ScoredEvent:
    """Минимальное представление события для формул (ProctoringEvent или словарь preview)."""

    event_type: str
    severity_score: int
    signal: str | None = None
    event_id: str | None = None


@dataclass
class RiskBreakdown:
    score: float  # 0..1 = risk_score_100 / 100
    level: str
    n: int
    total_severity: int
    factors: list[dict[str, Any]]  # по типам: {event_type, signal, count, severity_sum, contribution, event_ids}

    def to_dict(self) -> dict[str, Any]:
        return {"score": self.score, "level": self.level, "n": self.n, "total_severity": self.total_severity, "factors": self.factors}


def evaluate(events: Iterable[ScoredEvent]) -> RiskBreakdown:
    """Формула риска по набору событий (без окна и сглаживания — накопительно за всю сессию, как в OpenProctorAI).

    factors — «top factors» по типам, отсортированы по severity_sum, затем count; contribution — доля итогового
    score, распределённая пропорционально severity (при нулевой severity — пропорционально количеству).
    """
    evs = list(events)
    n = len(evs)
    total = sum(max(0, int(e.severity_score or 0)) for e in evs)
    score = risk_score_100(n, total) / 100.0
    by_type: dict[str, dict[str, Any]] = {}
    for e in evs:
        f = by_type.setdefault(e.event_type, {"event_type": e.event_type, "signal": e.signal or e.event_type.lower(), "count": 0, "severity_sum": 0, "contribution": 0.0, "event_ids": []})
        f["count"] += 1
        f["severity_sum"] += max(0, int(e.severity_score or 0))
        if e.event_id:
            f["event_ids"].append(e.event_id)
    for f in by_type.values():
        share = (f["severity_sum"] / total) if total > 0 else (f["count"] / n if n else 0.0)
        f["contribution"] = round(score * share, 6)
    factors = sorted(by_type.values(), key=lambda f: (-f["severity_sum"], -f["count"], f["event_type"]))
    return RiskBreakdown(score=score, level=risk_level(score), n=n, total_severity=total, factors=factors)


def cumulative_timeline(events: Iterable[tuple[float, ScoredEvent]]) -> list[tuple[float, RiskBreakdown]]:
    """Накопительная формула в момент каждого события (risk timeline): [(t, breakdown по событиям ≤ t)].

    Считается инкрементально (O(n·типов)); factors без event_ids — для snapshots достаточно счётчиков по типам.
    """
    out: list[tuple[float, RiskBreakdown]] = []
    n, total = 0, 0
    by_type: dict[str, dict[str, Any]] = {}
    for t, e in sorted(events, key=lambda x: x[0]):
        sev = max(0, int(e.severity_score or 0))
        n, total = n + 1, total + sev
        f = by_type.setdefault(e.event_type, {"event_type": e.event_type, "signal": e.signal or e.event_type.lower(), "count": 0, "severity_sum": 0})
        f["count"] += 1
        f["severity_sum"] += sev
        score = risk_score_100(n, total) / 100.0
        factors = [{**f, "contribution": round(score * ((f["severity_sum"] / total) if total > 0 else f["count"] / n), 6)} for f in by_type.values()]
        factors.sort(key=lambda f: (-f["severity_sum"], -f["count"], f["event_type"]))
        out.append((t, RiskBreakdown(score=score, level=risk_level(score), n=n, total_severity=total, factors=factors)))
    return out


@dataclass
class VerdictResult:
    verdict: str
    total_violations: int
    total_severity: int
    effective_severity: int
    violation_types: list[str]
    type_counts: dict[str, int]
    score_percent: int
    pass_mark: float

    def summary(self) -> dict[str, Any]:
        return {
            "total_violations": self.total_violations, "total_severity": self.total_severity, "effective_severity": self.effective_severity, "violation_types": self.violation_types,
            "type_counts": self.type_counts, "score_percent": self.score_percent, "pass_mark": self.pass_mark, "analysis_version": ANALYSIS_VERSION,
        }


def verdict_for(violations: Iterable[ScoredEvent], *, score: float | None, max_score: float | None, pass_mark: float | None = None) -> VerdictResult:
    """Порт ExamAnalyzer.analyze (без оценивания — баллы считает Proctor, services/sessions._grade_session).

    effective = Σseverity, а если все severity нулевые — n·2. Проходной балл сравнивается с процентом без округления;
    для целого проходного это эквивалентно int(percent) ≥ pass_mark в OpenProctorAI.
    """
    evs = list(violations)
    total = sum(max(0, int(e.severity_score or 0)) for e in evs)
    effective = total if total > 0 else len(evs) * 2
    percent = (float(score or 0.0) / float(max_score) * 100.0) if max_score else 0.0
    mark = float(pass_mark) if pass_mark is not None else DEFAULT_PASS_MARK
    if effective == 0 and percent >= mark:
        verdict = "passed"
    elif effective == 0:
        verdict = "failed"  # нарушений нет, но балл ниже проходного
    elif effective <= SUSPICIOUS_THRESHOLD:
        verdict = "suspicious"
    elif effective <= VIOLATION_THRESHOLD:
        verdict = "warning"
    else:
        verdict = "violation"
    counts = Counter(e.event_type for e in evs)
    return VerdictResult(verdict=verdict, total_violations=len(evs), total_severity=total, effective_severity=effective, violation_types=sorted(counts), type_counts=dict(sorted(counts.items())), score_percent=int(percent), pass_mark=mark)

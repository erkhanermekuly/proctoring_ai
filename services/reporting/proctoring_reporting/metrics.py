"""Метрики научной оценки (ТЗ §37): precision/recall/F1/FPR/FNR по детекторам, agreement AI↔human,
inter-rater Cohen's kappa, single-signal vs multimodal, эффект temporal smoothing.

Ground truth: human review CONFIRMED = true positive, REJECTED = false positive; ручной инцидент проктора (source=manual),
подтверждённый и не сопровождавшийся AI-флагом того же типа в той же сессии, = false negative."""

from __future__ import annotations

from collections import Counter, defaultdict
from typing import Any


def _rate(num: float, den: float) -> float | None:
    return round(num / den, 4) if den else None


def cohen_kappa(pairs: list[tuple[str, str]]) -> float | None:
    """Kappa для двух оценщиков по списку (оценка1, оценка2)."""
    n = len(pairs)
    if n == 0:
        return None
    cats = sorted({a for a, _ in pairs} | {b for _, b in pairs})
    po = sum(1 for a, b in pairs if a == b) / n
    c1, c2 = Counter(a for a, _ in pairs), Counter(b for _, b in pairs)
    pe = sum((c1[c] / n) * (c2[c] / n) for c in cats)
    if pe >= 1.0:
        return 1.0
    return round((po - pe) / (1 - pe), 4)


def research_metrics(data: dict[str, Any]) -> dict[str, Any]:
    incidents = [i for i in data.get("incidents") or [] if not i.get("is_technical")]
    snapshots = data.get("snapshots") or []
    sessions_total = int(data.get("sessions_total") or len({i.get("session_id") for i in incidents}))
    key_field = data.get("group_by") or "incident_type"

    def key_of(i: dict[str, Any]) -> str:
        return str(i.get("detector") or i.get(key_field) or i.get("incident_type") or "unknown")

    stats: dict[str, dict[str, int]] = defaultdict(lambda: {"tp": 0, "fp": 0, "fn": 0, "inconclusive": 0, "pending": 0, "total": 0})
    ai_flag_sessions: dict[str, set[str]] = defaultdict(set)
    manual_confirmed: list[tuple[str, str]] = []
    for i in incidents:
        k = key_of(i)
        st = str(i.get("status"))
        is_manual = str(i.get("source") or "") == "manual"
        if is_manual:
            if st == "CONFIRMED":
                manual_confirmed.append((k, str(i.get("session_id"))))
            continue
        stats[k]["total"] += 1
        ai_flag_sessions[k].add(str(i.get("session_id")))
        if st == "CONFIRMED":
            stats[k]["tp"] += 1
        elif st == "REJECTED":
            stats[k]["fp"] += 1
        elif st == "INCONCLUSIVE":
            stats[k]["inconclusive"] += 1
        else:
            stats[k]["pending"] += 1
    for k, sid in manual_confirmed:
        if sid not in ai_flag_sessions.get(k, set()):
            stats[k]["fn"] += 1
    per_detector: dict[str, dict[str, Any]] = {}
    for k, s in sorted(stats.items()):
        tp, fp, fn = s["tp"], s["fp"], s["fn"]
        tn = max(0, sessions_total - len(ai_flag_sessions.get(k, set())) - sum(1 for kk, _ in manual_confirmed if kk == k))
        precision, recall = _rate(tp, tp + fp), _rate(tp, tp + fn)
        f1 = _rate(2 * precision * recall, precision + recall) if precision is not None and recall is not None and (precision + recall) else None
        per_detector[k] = {**s, "tn": tn, "precision": precision, "recall": recall, "f1": f1, "fpr": _rate(fp, fp + tn), "fnr": _rate(fn, fn + tp), "reviewed": tp + fp + s["inconclusive"]}
    tp_all = sum(s["tp"] for s in stats.values())
    fp_all = sum(s["fp"] for s in stats.values())
    fn_all = sum(s["fn"] for s in stats.values())
    reviewed = [i for i in incidents if str(i.get("source") or "") != "manual" and str(i.get("status")) in ("CONFIRMED", "REJECTED", "INCONCLUSIVE")]
    agreement = _rate(sum(1 for i in reviewed if i.get("status") == "CONFIRMED"), len(reviewed))
    # inter-rater: первые два независимых ревьюера по инцидентам с ≥2 review
    pairs: list[tuple[str, str]] = []
    for i in incidents:
        reviews = [r for r in i.get("reviews") or [] if r.get("decision") in ("CONFIRMED", "REJECTED", "INCONCLUSIVE")]
        seen: dict[str, str] = {}
        for r in reviews:
            rid = str(r.get("reviewer_id"))
            if rid not in seen:
                seen[rid] = str(r["decision"])
        if len(seen) >= 2:
            a, b = list(seen.values())[:2]
            pairs.append((a, b))
    kappa = cohen_kappa(pairs)
    # single-signal vs multimodal (factors.co_occurring_families)
    multimodal = [i for i in incidents if len((i.get("factors") or {}).get("co_occurring_families") or []) >= 2]
    single = [i for i in incidents if i not in multimodal]

    def conf_rate(rows: list[dict[str, Any]]) -> float | None:
        rv = [r for r in rows if r.get("status") in ("CONFIRMED", "REJECTED")]
        return _rate(sum(1 for r in rv if r["status"] == "CONFIRMED"), len(rv))

    diffs = [abs(float(s.get("raw_score") or 0.0) - float(s.get("score") or 0.0)) for s in snapshots if s.get("raw_score") is not None and s.get("score") is not None]
    # session-level accuracy: сессии с ≥1 подтверждённым инцидентом vs сессии, где AI флаги были только отклонены
    sess_status: dict[str, set[str]] = defaultdict(set)
    for i in incidents:
        sess_status[str(i.get("session_id"))].add(str(i.get("status")))
    sess_tp = sum(1 for st in sess_status.values() if "CONFIRMED" in st)
    sess_fp = sum(1 for st in sess_status.values() if "CONFIRMED" not in st and "REJECTED" in st)
    return {
        "report_type": "research", "exam_id": data.get("exam_id"), "generated_at": data.get("generated_at"), "sessions_total": sessions_total,
        "incidents_total": len(incidents), "reviewed_total": len(reviewed),
        "per_detector": per_detector,
        "overall": {"tp": tp_all, "fp": fp_all, "fn": fn_all, "precision": _rate(tp_all, tp_all + fp_all), "recall": _rate(tp_all, tp_all + fn_all), "f1": (_rate(2 * tp_all, 2 * tp_all + fp_all + fn_all))},
        "session_level": {"sessions_with_confirmed": sess_tp, "sessions_only_rejected": sess_fp, "precision": _rate(sess_tp, sess_tp + sess_fp)},
        "agreement_ai_human": {"rate": agreement, "reviewed": len(reviewed), "confirmed": sum(1 for i in reviewed if i.get("status") == "CONFIRMED"), "rejected": sum(1 for i in reviewed if i.get("status") == "REJECTED"), "inconclusive": sum(1 for i in reviewed if i.get("status") == "INCONCLUSIVE")},
        "inter_rater": {"cohen_kappa": kappa, "pairs": len(pairs), "interpretation": (None if kappa is None else "strong" if kappa >= 0.8 else "moderate" if kappa >= 0.6 else "weak" if kappa >= 0.4 else "poor")},
        "fusion": {"single_signal": {"count": len(single), "share": _rate(len(single), len(incidents)), "confirm_rate": conf_rate(single)}, "multimodal": {"count": len(multimodal), "share": _rate(len(multimodal), len(incidents)), "confirm_rate": conf_rate(multimodal)}},
        "temporal_smoothing": {"snapshots": len(diffs), "mean_abs_diff": (round(sum(diffs) / len(diffs), 4) if diffs else None), "max_abs_diff": (round(max(diffs), 4) if diffs else None)},
        "ground_truth": "CONFIRMED=TP, REJECTED=FP (human review); manual CONFIRMED без AI-флага=FN",
    }

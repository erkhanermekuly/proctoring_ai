"""Генерирует packages/risk-engine/vectors.json — эталон для TypeScript-порта."""

from __future__ import annotations

import json
from pathlib import Path

from risk_engine import RiskEngine, load_profile

OUT = Path(__file__).resolve().parents[2] / "vectors.json"


def e(id_, t, start, end=None, conf=0.9, q=0.9, sev=None):
    return {"id": id_, "event_type": t, "started_at": start, "ended_at": end, "confidence": conf, "quality": q, "severity": sev}


CASES = [
    {"name": "single-frame phone unconfirmed", "profile": "balanced", "events": [e("e1", "PHONE_DETECTED", 100, 100.2)], "probe_at": [100.2, 101.0]},
    {"name": "confirmed phone", "profile": "balanced", "events": [e("e1", "PHONE_DETECTED", 100, 103, 0.9, 1.0)], "probe_at": [103.0, 110.0, 160.0, 300.0]},
    {"name": "low quality excluded", "profile": "balanced", "events": [e("e1", "PHONE_DETECTED", 100, 103, 0.9, 0.1)], "probe_at": [103.0]},
    {"name": "phone + head_away interaction", "profile": "balanced", "events": [e("p", "PHONE_DETECTED", 100, 103, 1.0, 1.0), e("h", "HEAD_AWAY", 95, 110, 1.0, 1.0)], "probe_at": [104.0, 110.0, 130.0]},
    {"name": "technical only", "profile": "balanced", "events": [e("c", "CAMERA_LOST", 100, None, 1.0, 1.0), e("n", "NETWORK_LOST", 100, None, 1.0, 1.0)], "probe_at": [101.0, 130.0]},
    {"name": "saturation clip", "profile": "strict", "events": [e("a", "PHONE_DETECTED", 100, 105, 1, 1), e("b", "MULTIPLE_FACES", 100, 105, 1, 1), e("c", "IDENTITY_MISMATCH", 100, 105, 1, 1), e("d", "TAB_HIDDEN", 90, 105, 1, 1)], "probe_at": [105.0]},
    {"name": "low profile stricter confirmation", "profile": "low", "events": [e("p", "PHONE_DETECTED", 100, 102.5, 0.9, 0.9), e("h", "HEAD_AWAY", 100, 110, 0.9, 0.9)], "probe_at": [102.5, 110.0]},
    {"name": "ongoing events", "profile": "balanced", "events": [e("f", "FACE_MISSING", 100, None, 0.8, 0.7), e("v", "VOICE_ACTIVITY", 105, None, 0.6, 0.9)], "probe_at": [101.0, 104.0, 115.0, 140.0]},
    {"name": "smoothing chain", "profile": "balanced", "events": [e("p", "PHONE_DETECTED", 100, 120, 1.0, 1.0)], "timeline": [95.0, 125.0, 5.0]},
    {
        "name": "incident grouping",
        "profile": "balanced",
        "events": [e("t1", "TAB_HIDDEN", 100, 104), e("t2", "TAB_HIDDEN", 110, 112), e("t3", "TAB_HIDDEN", 200, 203), e("f1", "FACE_MISSING", 101, 106), e("p0", "PHONE_DETECTED", 300, 300.3), e("c1", "CAMERA_LOST", 400, 405), e("v1", "VOICE_ACTIVITY", 205, 215, 0.7, 0.8), e("m1", "PROCTOR_MANUAL", 250, 250, 1.0, 1.0, "high")],
        "probe_at": [215.0],
        "now": 500.0,
    },
]


def main() -> None:
    cases = []
    for c in CASES:
        eng = RiskEngine(load_profile(c["profile"]))
        events = RiskEngine.events_from_dicts(c["events"])
        probes = []
        if "timeline" in c:
            start, end, step = c["timeline"]
            prev = None
            t = start
            n = 0
            while t <= end + 1e-9:
                r = eng.evaluate(events, t, prev)
                probes.append({"at": t, "previous_smoothed": prev, "raw_score": round(r.raw_score, 9), "score": round(r.smoothed_score, 9), "technical_score": round(r.technical_score, 9), "level": r.level})
                prev = r.smoothed_score
                n += 1
                t = start + n * step
        for at in c.get("probe_at", []):
            r = eng.evaluate(events, at)
            probes.append({"at": at, "previous_smoothed": None, "raw_score": round(r.raw_score, 9), "score": round(r.smoothed_score, 9), "technical_score": round(r.technical_score, 9), "level": r.level, "contributions": [x.to_dict() for x in r.contributions], "interactions": [x.to_dict() for x in r.interactions]})
        out = {"name": c["name"], "profile": c["profile"], "events": c["events"], "probes": probes}
        if "now" in c:
            out["now"] = c["now"]
            out["incidents"] = [g.to_dict() for g in eng.group_incidents(events, now=c["now"])]
        cases.append(out)
    OUT.write_text(json.dumps({"version": "1.0.0", "rule_version": load_profile("balanced").rule_version, "cases": cases}, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"written {OUT} ({len(cases)} cases)")


if __name__ == "__main__":
    main()

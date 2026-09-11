"""Unit-тесты Risk Engine (ТЗ §15, §29 Unit: Risk Engine)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from risk_engine import RiskEngine, RiskEvent, load_profile, profile_from_dict


@pytest.fixture
def engine() -> RiskEngine:
    return RiskEngine(load_profile("balanced"))


def ev(id_, type_, start, end=None, conf=0.9, quality=0.9, severity=None):
    return RiskEvent(id=id_, event_type=type_, started_at=start, ended_at=end, confidence=conf, quality=quality, severity=severity)


def test_single_frame_phone_is_not_confirmed(engine):
    """Phone/object detection не подтверждается по одному кадру (ТЗ §13)."""
    r = engine.evaluate([ev("e1", "PHONE_DETECTED", 100.0, 100.2)], at=100.2)
    assert r.raw_score == 0.0
    assert [c.signal for c in r.unconfirmed] == ["phone"]


def test_confirmed_phone_scores_weight_times_quality(engine):
    r = engine.evaluate([ev("e1", "PHONE_DETECTED", 100.0, 103.0, conf=0.9, quality=1.0)], at=103.0)
    assert r.raw_score == pytest.approx(0.7 * 1.0 * 0.9)
    assert r.contributions[0].signal == "phone"
    assert r.evidence_trigger is True
    assert r.level == "medium"


def test_low_quality_reduces_not_raises(engine):
    """Низкое качество снижает confidence, а не повышает риск (ТЗ §15)."""
    good = engine.evaluate([ev("e1", "PHONE_DETECTED", 100.0, 103.0, conf=0.9, quality=0.9)], at=103.0)
    bad = engine.evaluate([ev("e1", "PHONE_DETECTED", 100.0, 103.0, conf=0.9, quality=0.5)], at=103.0)
    very_bad = engine.evaluate([ev("e1", "PHONE_DETECTED", 100.0, 103.0, conf=0.9, quality=0.1)], at=103.0)
    assert good.raw_score > bad.raw_score > very_bad.raw_score == 0.0


def test_combination_adds_gamma_interaction(engine):
    events = [ev("p", "PHONE_DETECTED", 100.0, 103.0, conf=1.0, quality=1.0), ev("h", "HEAD_AWAY", 95.0, 110.0, conf=1.0, quality=1.0)]
    r = engine.evaluate(events, at=110.0)
    # phone: s=1 (после окончания decay exp(-7/30)), head: s=1
    phone_s = pytest.approx(__import__("math").exp(-7 / 30))
    assert r.contributions[0].signal == "phone"
    assert r.contributions[0].s == phone_s
    assert any(i.signal_a == "head_away" and i.signal_b == "phone" for i in r.interactions)
    expected = 0.7 * r.contributions[0].s + 0.2 * 1.0 + 0.2 * r.contributions[0].s * 1.0
    assert r.raw_score == pytest.approx(expected)


def test_technical_events_do_not_raise_academic_risk(engine):
    r = engine.evaluate([ev("c", "CAMERA_LOST", 100.0, None), ev("n", "NETWORK_LOST", 100.0, None)], at=130.0)
    assert r.raw_score == 0.0
    assert r.technical_score > 0.0
    assert {c.signal for c in r.technical_contributions} == {"camera_lost", "network_lost"}


def test_score_is_clipped_and_not_simple_sum(engine):
    events = [
        ev("a", "PHONE_DETECTED", 100.0, 105.0, 1.0, 1.0),
        ev("b", "MULTIPLE_FACES", 100.0, 105.0, 1.0, 1.0),
        ev("c", "IDENTITY_MISMATCH", 100.0, 105.0, 1.0, 1.0),
        ev("d", "TAB_HIDDEN", 90.0, 105.0, 1.0, 1.0),
    ]
    r = engine.evaluate(events, at=105.0)
    assert r.raw_score == 1.0
    assert sum(c.contribution for c in r.contributions) > 1.0


def test_decay_after_event_end(engine):
    events = [ev("p", "PHONE_DETECTED", 100.0, 103.0, 1.0, 1.0)]
    now = engine.evaluate(events, at=103.0).raw_score
    later = engine.evaluate(events, at=133.0).raw_score
    gone = engine.evaluate(events, at=300.0).raw_score
    assert now > later > 0
    assert gone == 0.0  # вне rolling window


def test_timeline_smoothing_is_monotone_ramp(engine):
    events = [ev("p", "PHONE_DETECTED", 100.0, 120.0, 1.0, 1.0)]
    tl = engine.timeline(events, 95.0, 125.0, step=5.0)
    scores = [s.smoothed_score for s in tl]
    assert scores[0] == 0.0
    assert all(b >= a for a, b in zip(scores[1:4], scores[2:5]))
    raw = [s.raw_score for s in tl]
    assert max(scores) < max(raw) or max(raw) == 0  # сглаживание не выше сырого пика


def test_profiles_ordering():
    events = [ev("p", "PHONE_DETECTED", 100.0, 103.0, 0.9, 0.9), ev("h", "HEAD_AWAY", 100.0, 110.0, 0.9, 0.9)]
    low = RiskEngine(load_profile("low")).evaluate(events, at=110.0).raw_score
    bal = RiskEngine(load_profile("balanced")).evaluate(events, at=110.0).raw_score
    strict = RiskEngine(load_profile("strict")).evaluate(events, at=110.0).raw_score
    assert low < bal < strict


def test_custom_profile_and_disabled_signals():
    base = load_profile("balanced").to_dict()
    base.update({"id": "custom", "version": "custom-7", "author": "admin", "disabled_signals": ["gaze_away", "head_away"]})
    p = profile_from_dict(base)
    r = RiskEngine(p).evaluate([ev("h", "HEAD_AWAY", 100.0, 120.0, 1.0, 1.0), ev("g", "GAZE_AWAY", 100.0, 120.0, 1.0, 1.0)], at=120.0)
    assert r.raw_score == 0.0  # accommodations: отключённые gaze/behavior rules (ТЗ §27)
    assert r.profile_version == "custom-7"


def test_incident_grouping_merges_neighbours_and_escalates(engine):
    events = [
        ev("t1", "TAB_HIDDEN", 100.0, 104.0),
        ev("t2", "TAB_HIDDEN", 110.0, 112.0),  # gap 6s < 20s -> merge
        ev("t3", "TAB_HIDDEN", 200.0, 203.0),  # новый инцидент
        ev("f1", "FACE_MISSING", 101.0, 106.0),  # независимая family, есть gamma face_missing+tab_hidden
        ev("p0", "PHONE_DETECTED", 300.0, 300.3),  # неподтверждённый — не создаёт инцидент
        ev("c1", "CAMERA_LOST", 400.0, 405.0),  # технический
    ]
    groups = engine.group_incidents(events, now=500.0)
    by_family = {}
    for g in groups:
        by_family.setdefault(g.family, []).append(g)
    assert len(by_family["browser_focus"]) == 2
    first = by_family["browser_focus"][0]
    assert first.event_ids == ["t1", "t2"]
    assert first.escalated is True and first.severity == "high" and first.base_severity == "medium"
    assert "face" in first.co_occurring_families
    assert by_family["browser_focus"][1].escalated is False
    assert all("p0" not in g.event_ids for g in groups)
    tech = by_family["device"][0]
    assert tech.category == "technical"


def test_vectors_match_python_reference():
    """Векторы для TS-порта воспроизводимы (ADR-007: воспроизводимость)."""
    path = Path(__file__).resolve().parents[2] / "vectors.json"
    if not path.exists():
        pytest.skip("vectors.json ещё не сгенерирован")
    doc = json.loads(path.read_text(encoding="utf-8"))
    for case in doc["cases"]:
        eng = RiskEngine(load_profile(case["profile"]))
        events = RiskEngine.events_from_dicts(case["events"])
        for probe in case["probes"]:
            r = eng.evaluate(events, probe["at"], probe.get("previous_smoothed"))
            assert r.raw_score == pytest.approx(probe["raw_score"], abs=1e-6), case["name"]
            assert r.smoothed_score == pytest.approx(probe["score"], abs=1e-6), case["name"]
            assert r.technical_score == pytest.approx(probe["technical_score"], abs=1e-6), case["name"]
            assert r.level == probe["level"], case["name"]
        if "incidents" in case:
            groups = [g.to_dict() for g in eng.group_incidents(events, now=case["now"])]
            assert [(g["family"], g["event_ids"], g["severity"]) for g in groups] == [
                (g["family"], g["event_ids"], g["severity"]) for g in case["incidents"]
            ], case["name"]

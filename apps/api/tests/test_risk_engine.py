from types import SimpleNamespace

from app.risk_engine import calculate_risk


def event(kind: str, confidence: float = 1, quality: float = 1):
    return SimpleNamespace(event_type=kind, confidence=confidence, quality_score=quality)


def test_quality_reduces_risk_and_technical_is_separate() -> None:
    high = calculate_risk([event("PHONE_DETECTED")])
    low = calculate_risk([event("PHONE_DETECTED", quality=0.2)])
    technical = calculate_risk([event("NETWORK_LOST")])
    assert low.score < high.score
    assert technical.score == 0
    assert technical.technical_events == ["NETWORK_LOST"]


def test_independent_fusion_and_smoothing_are_explainable() -> None:
    single = calculate_risk([event("PHONE_DETECTED")])
    fused = calculate_risk([event("PHONE_DETECTED"), event("VOICE_ACTIVITY")], single.score)
    assert fused.score > single.score
    assert any("combination" in factor for factor in fused.factors)


def test_factors_decay_with_score_and_explain_it() -> None:
    first = calculate_risk([event("PHONE_DETECTED"), event("TAB_HIDDEN")])
    assert abs(sum(f["contribution"] for f in first.factors) - first.score) < 1e-3
    # Окно без событий: score затухает, но остаётся объяснённым прежними факторами.
    later = calculate_risk([], first.score, "BALANCED", first.factors)
    assert 0 < later.score < first.score
    assert {f["event_type"] for f in later.factors} == {"PHONE_DETECTED", "TAB_HIDDEN"}
    assert abs(sum(f["contribution"] for f in later.factors) - later.score) < 1e-3


def test_screen_share_stop_and_track_end_count_once() -> None:
    both = calculate_risk([event("SCREEN_SHARE_STOP"), event("SCREEN_TRACK_ENDED")])
    single = calculate_risk([event("SCREEN_SHARE_STOP")])
    assert both.score == single.score
    assert [f["event_type"] for f in both.factors] == ["SCREEN_SHARE_STOP"]


def test_head_away_is_weak_and_copy_paste_can_be_ignored() -> None:
    head = calculate_risk([event("HEAD_AWAY")])
    phone = calculate_risk([event("PHONE_DETECTED")])
    assert 0 < head.score < phone.score
    ignored = calculate_risk([event("COPY_PASTE")], ignored_types=frozenset({"COPY_PASTE"}))
    assert ignored.score == 0 and ignored.factors == []


def test_legacy_score_without_factors_is_carried_over() -> None:
    result = calculate_risk([], 0.3, "BALANCED", [])
    assert result.factors and result.factors[0].get("carry_over") is True

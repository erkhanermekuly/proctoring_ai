"""Серверный Risk Engine сессии (ТЗ §15).

R(t) = clip(Σ wᵢ·sᵢ·qᵢ + Σ γᵢⱼ·sᵢ·sⱼ, 0, 1) по событиям окна (rolling window), затем
временное сглаживание (EMA с коэффициентом профиля). Вклад каждого фактора сглаживается
тем же коэффициентом, поэтому сумма вкладов всегда равна итоговому score: ненулевой риск
всегда объясним списком факторов, даже когда исходные события уже вышли из окна.

- Технические события (камера, микрофон, сеть) в академический риск не входят.
- Низкое качество/уверенность уменьшают вклад, но не повышают риск.
- Сигналы одного действия (SCREEN_SHARE_STOP и SCREEN_TRACK_ENDED) считаются одним.
"""

from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any

from app.event_catalog import TECHNICAL_EVENT_TYPES

TECHNICAL = TECHNICAL_EVENT_TYPES
WEIGHTS = {
    "FACE_MISSING": 0.22,
    "MULTIPLE_FACES": 0.45,
    "IDENTITY_MISMATCH": 0.55,
    "HEAD_AWAY": 0.1,
    "PHONE_DETECTED": 0.5,
    "BOOK_PAPER_DETECTED": 0.3,
    "VOICE_ACTIVITY": 0.12,
    "MULTIPLE_SPEAKERS": 0.35,
    "TAB_HIDDEN": 0.25,
    "WINDOW_BLUR": 0.1,
    "FULLSCREEN_EXIT": 0.25,
    "COPY_PASTE": 0.05,
    "SCREEN_SHARE_STOP": 0.45,
}
# Одно действие студента может породить несколько событий браузера: считаем его один раз.
SIGNAL_ALIASES = {"SCREEN_TRACK_ENDED": "SCREEN_SHARE_STOP"}
COMBINATIONS = {
    ("PHONE_DETECTED", "VOICE_ACTIVITY"): 0.18,
    ("MULTIPLE_FACES", "VOICE_ACTIVITY"): 0.2,
    ("TAB_HIDDEN", "SCREEN_SHARE_STOP"): 0.15,
}
# CUSTOM: множитель и сглаживание BALANCED, веса сигналов — из настроек политики
# (PolicySettings.risk_weights поверх WEIGHTS; без них — как BALANCED).
PROFILES = {
    "LOW": (0.7, 0.25),
    "BALANCED": (1.0, 0.4),
    "STRICT": (1.2, 0.55),
    "CUSTOM": (1.0, 0.4),
}
RULE_VERSION = "risk-rules-v2"
# Версия правил и весов: идентификатор, дата и автор (ТЗ §15, ADR-007).
RULE_METADATA = {
    "version": RULE_VERSION,
    "date": "2026-09-29",
    "author": "proctoring-platform",
    "changes": "HEAD_AWAY, COPY_PASTE weights; screen-share alias; decaying factor contributions",
}
MIN_CONTRIBUTION = 0.0005
CARRY_OVER_KEY = "carry_over"


@dataclass(frozen=True)
class RiskResult:
    score: float
    academic_raw: float
    factors: list[dict[str, Any]]
    technical_events: list[str]
    profile: str
    version: str = RULE_VERSION


def signal_of(event_type: str) -> str:
    return SIGNAL_ALIASES.get(event_type, event_type)


def factor_key(factor: dict[str, Any]) -> str:
    combination = factor.get("combination")
    if isinstance(combination, list | tuple):
        return "+".join(str(item) for item in combination)
    if factor.get(CARRY_OVER_KEY):
        return CARRY_OVER_KEY
    return str(factor.get("event_type", ""))


def _previous_contributions(
    previous_factors: Iterable[dict[str, Any]] | None, previous_score: float
) -> tuple[dict[str, float], dict[str, dict[str, Any]]]:
    contributions: dict[str, float] = {}
    templates: dict[str, dict[str, Any]] = {}
    for factor in previous_factors or []:
        try:
            value = float(factor.get("contribution", 0))
        except (TypeError, ValueError):
            continue
        key = factor_key(factor)
        if value <= 0 or not key:
            continue
        contributions[key] = contributions.get(key, 0.0) + value
        templates[key] = factor
    total = sum(contributions.values())
    if previous_score > 0:
        if total <= 0:
            # Прежние версии правил не сохраняли сглаженные вклады: остаток виден как
            # «ранее зафиксированные сигналы», а не пропадает из объяснения.
            contributions = {CARRY_OVER_KEY: previous_score}
            templates = {CARRY_OVER_KEY: {CARRY_OVER_KEY: True}}
        elif abs(total - previous_score) > 1e-6:
            scale = previous_score / total
            contributions = {key: value * scale for key, value in contributions.items()}
    return contributions, templates


def calculate_risk(
    events: Iterable[Any],
    previous_score: float = 0,
    profile: str = "BALANCED",
    previous_factors: Iterable[dict[str, Any]] | None = None,
    *,
    ignored_types: frozenset[str] = frozenset(),
    weights: Mapping[str, float] | None = None,
) -> RiskResult:
    """``events`` — события окна (event_type, confidence, quality_score); ``weights`` —
    веса сигналов профиля CUSTOM поверх ``WEIGHTS``."""
    multiplier, alpha = PROFILES.get(profile, PROFILES["BALANCED"])
    signal_weights = {**WEIGHTS, **weights} if weights else WEIGHTS
    strongest: dict[str, float] = {}
    technical: set[str] = set()
    for event in events:
        if event.event_type in TECHNICAL:
            technical.add(event.event_type)
            continue
        if event.event_type in ignored_types:
            continue
        quality = float(event.quality_score if event.quality_score is not None else 1)
        confidence = float(event.confidence if event.confidence is not None else 1)
        strength = max(0.0, min(1.0, quality * confidence))
        signal = signal_of(event.event_type)
        strongest[signal] = max(strongest.get(signal, 0.0), strength)

    window: dict[str, float] = {}
    templates: dict[str, dict[str, Any]] = {}
    for signal, strength in strongest.items():
        contribution = signal_weights.get(signal, 0) * strength * multiplier
        if contribution > 0:
            window[signal] = contribution
            templates[signal] = {"event_type": signal, "strength": round(strength, 4)}
    for (left, right), gamma in COMBINATIONS.items():
        if left in strongest and right in strongest:
            contribution = gamma * strongest[left] * strongest[right] * multiplier
            if contribution > 0:
                key = f"{left}+{right}"
                window[key] = contribution
                templates[key] = {"combination": [left, right]}
    raw_total = sum(window.values())
    raw = max(0.0, min(1.0, raw_total))
    if raw_total > 1:
        window = {key: value / raw_total for key, value in window.items()}

    previous, previous_templates = _previous_contributions(previous_factors, previous_score)
    smoothed: dict[str, float] = {}
    for key in set(previous) | set(window):
        value = previous.get(key, 0.0) * (1 - alpha) + window.get(key, 0.0) * alpha
        if value >= MIN_CONTRIBUTION:
            smoothed[key] = value
    factors = []
    for key, value in smoothed.items():
        template = dict(templates.get(key) or previous_templates.get(key) or {"event_type": key})
        template.pop("window_contribution", None)
        template["contribution"] = round(value, 4)
        template["window_contribution"] = round(window.get(key, 0.0), 4)
        factors.append(template)
    factors.sort(key=lambda item: item["contribution"], reverse=True)
    score = max(0.0, min(1.0, sum(smoothed.values())))
    return RiskResult(round(score, 4), round(raw, 4), factors, sorted(technical), profile)

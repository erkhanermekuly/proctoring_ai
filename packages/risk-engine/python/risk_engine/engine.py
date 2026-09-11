"""Ядро Risk Engine (ТЗ §15).

Двухуровневая схема: тот же алгоритм используется локально в браузере
(``packages/risk-engine/src`` — TypeScript-порт, обязан совпадать с
``vectors.json``) для решения о записи evidence и на сервере для session risk.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Iterable

from .profiles import (
    RiskProfile,
    category_for_event_type,
    default_severity_for_event_type,
    family_for_event_type,
    signal_for_event_type,
)

SEVERITY_ORDER = {"low": 0, "medium": 1, "high": 2}
SEVERITY_BY_ORDER = {v: k for k, v in SEVERITY_ORDER.items()}


def clip01(x: float) -> float:
    return 0.0 if x < 0 else 1.0 if x > 1 else x


@dataclass(frozen=True)
class RiskEvent:
    """Нормализованное событие (ТЗ §13, §20 proctoring_events)."""

    id: str
    event_type: str
    started_at: float  # epoch seconds (UTC)
    ended_at: float | None = None  # None = продолжается
    confidence: float = 1.0
    quality: float = 1.0
    severity: str | None = None
    source: str = "client_ai"

    @property
    def signal(self) -> str | None:
        return signal_for_event_type(self.event_type)

    @property
    def category(self) -> str:
        return category_for_event_type(self.event_type)

    @property
    def family(self) -> str | None:
        return family_for_event_type(self.event_type)

    @property
    def effective_severity(self) -> str:
        return self.severity or default_severity_for_event_type(self.event_type)

    def end_or(self, t: float) -> float:
        return t if self.ended_at is None else self.ended_at


@dataclass
class Contribution:
    signal: str
    s: float
    q: float
    w: float
    contribution: float
    event_ids: list[str] = field(default_factory=list)
    confirmed: bool = True

    def to_dict(self) -> dict[str, Any]:
        return {
            "signal": self.signal,
            "s": round(self.s, 6),
            "q": round(self.q, 6),
            "w": round(self.w, 6),
            "contribution": round(self.contribution, 6),
            "event_ids": list(self.event_ids),
        }


@dataclass
class Interaction:
    signal_a: str
    signal_b: str
    gamma: float
    contribution: float

    def to_dict(self) -> dict[str, Any]:
        return {
            "signals": [self.signal_a, self.signal_b],
            "gamma": round(self.gamma, 6),
            "contribution": round(self.contribution, 6),
        }


@dataclass
class RiskResult:
    at: float
    raw_score: float
    smoothed_score: float
    level: str
    academic_score: float
    technical_score: float
    contributions: list[Contribution]
    interactions: list[Interaction]
    technical_contributions: list[Contribution]
    unconfirmed: list[Contribution]
    profile_version: str
    rule_version: str
    evidence_trigger: bool

    def top_factors(self, n: int = 5) -> list[dict[str, Any]]:
        items = sorted(self.contributions, key=lambda c: c.contribution, reverse=True)
        return [c.to_dict() for c in items[:n] if c.contribution > 0]

    def to_dict(self) -> dict[str, Any]:
        return {
            "at": self.at,
            "score": round(self.smoothed_score, 6),
            "raw_score": round(self.raw_score, 6),
            "level": self.level,
            "academic_score": round(self.academic_score, 6),
            "technical_score": round(self.technical_score, 6),
            "contributions": [c.to_dict() for c in self.contributions],
            "interactions": [i.to_dict() for i in self.interactions],
            "technical": [c.to_dict() for c in self.technical_contributions],
            "unconfirmed": [c.to_dict() for c in self.unconfirmed],
            "profile_version": self.profile_version,
            "rule_version": self.rule_version,
            "evidence_trigger": self.evidence_trigger,
        }


@dataclass
class RiskSnapshot:
    at: float
    raw_score: float
    smoothed_score: float
    level: str
    technical_score: float
    top_factors: list[dict[str, Any]]

    def to_dict(self) -> dict[str, Any]:
        return {
            "at": self.at,
            "raw_score": round(self.raw_score, 6),
            "score": round(self.smoothed_score, 6),
            "level": self.level,
            "technical_score": round(self.technical_score, 6),
            "top_factors": self.top_factors,
        }


@dataclass
class IncidentGroup:
    """Соседние события одной family объединяются в incident (ТЗ §15, §16)."""

    key: str
    family: str
    primary_type: str
    category: str
    started_at: float
    ended_at: float
    severity: str
    base_severity: str
    escalated: bool
    event_ids: list[str]
    event_types: list[str]
    factors: dict[str, int]
    co_occurring_families: list[str]
    max_confidence: float
    mean_quality: float

    def to_dict(self) -> dict[str, Any]:
        return {
            "key": self.key,
            "family": self.family,
            "primary_type": self.primary_type,
            "category": self.category,
            "started_at": self.started_at,
            "ended_at": self.ended_at,
            "severity": self.severity,
            "base_severity": self.base_severity,
            "escalated": self.escalated,
            "event_ids": list(self.event_ids),
            "event_types": list(self.event_types),
            "factors": dict(self.factors),
            "co_occurring_families": list(self.co_occurring_families),
            "max_confidence": round(self.max_confidence, 6),
            "mean_quality": round(self.mean_quality, 6),
        }


@dataclass
class _SignalState:
    s: float = 0.0
    q: float = 0.0
    score: float = 0.0
    event_ids: list[str] = field(default_factory=list)


class RiskEngine:
    """Вычисляет мгновенный и сглаженный риск с объяснением."""

    def __init__(self, profile: RiskProfile):
        self.profile = profile

    # ------------------------------------------------------------------ signals
    def _event_value(
        self, e: RiskEvent, t: float, spec_saturation: float, confirmation: float
    ) -> tuple[float, float, bool]:
        """Возвращает (s, q, confirmed) для одного события в момент t."""
        p = self.profile
        if e.started_at > t:
            return 0.0, 0.0, False
        end = min(e.end_or(t), t)
        if end < t - p.window_seconds:
            return 0.0, 0.0, False
        duration = max(0.0, end - e.started_at)
        confirmed = duration + 1e-9 >= confirmation * p.confirmation_multiplier
        if e.quality < p.min_quality:
            # плохое качество не подтверждает событие (ТЗ §12, §15)
            confirmed = False
        dur_factor = 1.0 if spec_saturation <= 0 else min(1.0, duration / spec_saturation)
        presence = 1.0 if t <= end + 1e-9 else math.exp(-(t - end) / p.decay_tau_seconds)
        s = clip01(presence * dur_factor)
        q = clip01(e.confidence) * clip01(e.quality)
        return s, q, confirmed

    def _signal_states(
        self, events: Iterable[RiskEvent], t: float
    ) -> tuple[dict[str, _SignalState], dict[str, _SignalState], dict[str, _SignalState]]:
        academic: dict[str, _SignalState] = {}
        technical: dict[str, _SignalState] = {}
        unconfirmed: dict[str, _SignalState] = {}
        for e in events:
            sig = e.signal
            if sig is None:
                continue
            spec = self.profile.signal_spec(sig)
            s, q, confirmed = self._event_value(e, t, spec.saturation_seconds, spec.confirmation_seconds)
            if s <= 0:
                continue
            target = technical if spec.category == "technical" else academic
            if not confirmed:
                target = unconfirmed
            st = target.setdefault(sig, _SignalState())
            score = s * q
            if score > st.score or (score == st.score and s > st.s):
                st.score, st.s, st.q = score, s, q
            st.event_ids.append(e.id)
        return academic, technical, unconfirmed

    # ----------------------------------------------------------------- evaluate
    def evaluate(
        self, events: Iterable[RiskEvent], at: float, previous_smoothed: float | None = None, dt: float | None = None
    ) -> RiskResult:
        """``dt`` — интервал с предыдущей оценки (с). Если задан, α пересчитывается на шаг 5 с:
        α_eff = 1 − (1 − α)^(dt/5), чтобы сглаживание не зависело от частоты вызовов (серверный режим)."""
        p = self.profile
        events = list(events)
        academic, technical, unconfirmed = self._signal_states(events, at)

        contributions: list[Contribution] = []
        linear = 0.0
        for sig, st in sorted(academic.items()):
            w = p.weight(sig)
            c = w * st.s * st.q
            linear += c
            contributions.append(Contribution(sig, st.s, st.q, w, c, sorted(st.event_ids), True))

        interactions: list[Interaction] = []
        for (a, b), gamma in sorted(p.gammas.items()):
            if a in academic and b in academic and a not in p.disabled_signals and b not in p.disabled_signals:
                c = gamma * academic[a].s * academic[b].s
                if c > 0:
                    linear += c
                    interactions.append(Interaction(a, b, gamma, c))

        raw = clip01(linear)
        tech_contribs: list[Contribution] = []
        tech_linear = 0.0
        for sig, st in sorted(technical.items()):
            w = p.technical_weight(sig)
            c = w * st.s * st.q
            tech_linear += c
            tech_contribs.append(Contribution(sig, st.s, st.q, w, c, sorted(st.event_ids), True))
        technical_score = clip01(tech_linear)

        unconf = [
            Contribution(sig, st.s, st.q, p.weight(sig), 0.0, sorted(st.event_ids), False)
            for sig, st in sorted(unconfirmed.items())
        ]

        if previous_smoothed is None:
            smoothed = raw
        else:
            alpha = p.smoothing_alpha
            if dt is not None and dt > 0:
                alpha = 1.0 - (1.0 - alpha) ** (dt / 5.0)
            smoothed = alpha * raw + (1.0 - alpha) * previous_smoothed
        smoothed = clip01(smoothed)
        contributions.sort(key=lambda c: (-c.contribution, c.signal))
        interactions.sort(key=lambda i: (-i.contribution, i.signal_a, i.signal_b))
        return RiskResult(
            at=at,
            raw_score=raw,
            smoothed_score=smoothed,
            level=p.level_for(smoothed),
            academic_score=raw,
            technical_score=technical_score,
            contributions=contributions,
            interactions=interactions,
            technical_contributions=tech_contribs,
            unconfirmed=unconf,
            profile_version=p.version,
            rule_version=p.rule_version,
            evidence_trigger=raw >= p.evidence_trigger,
        )

    # ----------------------------------------------------------------- timeline
    def timeline(
        self, events: Iterable[RiskEvent], start: float, end: float, step: float = 5.0
    ) -> list[RiskSnapshot]:
        """Последовательность сглаженных значений (rolling window + EMA)."""
        events = list(events)
        out: list[RiskSnapshot] = []
        prev: float | None = None
        t = start
        n = 0
        while t <= end + 1e-9:
            r = self.evaluate(events, t, prev)
            prev = r.smoothed_score
            out.append(
                RiskSnapshot(t, r.raw_score, r.smoothed_score, r.level, r.technical_score, r.top_factors(3))
            )
            n += 1
            t = start + n * step
        return out

    # ---------------------------------------------------------------- incidents
    def group_incidents(self, events: Iterable[RiskEvent], now: float | None = None) -> list[IncidentGroup]:
        """Группирует близкие события одной family в инциденты и эскалирует severity
        при сочетании независимых сигналов (ТЗ §15: комбинации могут повышать severity).
        """
        p = self.profile
        evs = sorted((e for e in events if e.signal is not None), key=lambda e: (e.started_at, e.id))
        if not evs:
            return []
        t_now = now if now is not None else max(e.end_or(e.started_at) for e in evs)
        groups: list[dict[str, Any]] = []
        open_by_family: dict[str, dict[str, Any]] = {}
        for e in evs:
            fam = e.family or e.signal or "unknown"
            spec = p.signal_spec(e.signal or "")
            end = e.end_or(t_now)
            duration = max(0.0, end - e.started_at)
            confirmed = duration + 1e-9 >= spec.confirmation_seconds * p.confirmation_multiplier
            if e.quality < p.min_quality:
                confirmed = False
            if not confirmed:
                continue  # неподтверждённые события не создают инцидент (ТЗ §13)
            g = open_by_family.get(fam)
            if g is not None and e.started_at - g["ended_at"] <= p.incident_merge_gap_seconds:
                g["events"].append(e)
                g["ended_at"] = max(g["ended_at"], end)
            else:
                g = {"family": fam, "started_at": e.started_at, "ended_at": end, "events": [e]}
                groups.append(g)
                open_by_family[fam] = g

        result: list[IncidentGroup] = []
        for idx, g in enumerate(groups):
            evs_g: list[RiskEvent] = g["events"]
            category = "technical" if all(ev.category == "technical" for ev in evs_g) else "academic"
            base_order = max(SEVERITY_ORDER[ev.effective_severity] for ev in evs_g)
            factors: dict[str, int] = {}
            for ev in evs_g:
                factors[ev.event_type] = factors.get(ev.event_type, 0) + 1
            primary = max(
                factors.items(),
                key=lambda kv: (SEVERITY_ORDER[default_severity_for_event_type(kv[0])], kv[1], kv[0]),
            )[0]
            # независимые academic families, пересекающиеся по времени (± merge gap)
            co: set[str] = set()
            if category == "academic":
                lo = g["started_at"] - p.incident_merge_gap_seconds
                hi = g["ended_at"] + p.incident_merge_gap_seconds
                for other in groups:
                    if other is g:
                        continue
                    if any(ev.category != "academic" for ev in other["events"]):
                        continue
                    if other["ended_at"] >= lo and other["started_at"] <= hi:
                        co.add(other["family"])
            escalated = False
            order = base_order
            if category == "academic" and len(co) + 1 >= p.severity_escalation_min_families and order < 2:
                own_signals = {ev.signal for ev in evs_g if ev.signal}
                other_signals = {
                    ev.signal for other in groups if other["family"] in co for ev in other["events"] if ev.signal
                }
                pair_ok = any(
                    (min(a, b), max(a, b)) in p.gammas for a in own_signals for b in other_signals
                )
                if pair_ok:
                    order += 1  # комбинация независимых сигналов повышает severity на уровень
                    escalated = True
            result.append(
                IncidentGroup(
                    key=f"{g['family']}:{idx}",
                    family=g["family"],
                    primary_type=primary,
                    category=category,
                    started_at=g["started_at"],
                    ended_at=g["ended_at"],
                    severity=SEVERITY_BY_ORDER[order],
                    base_severity=SEVERITY_BY_ORDER[base_order],
                    escalated=escalated,
                    event_ids=[ev.id for ev in evs_g],
                    event_types=[ev.event_type for ev in evs_g],
                    factors=factors,
                    co_occurring_families=sorted(co),
                    max_confidence=max(ev.confidence for ev in evs_g),
                    mean_quality=sum(ev.quality for ev in evs_g) / len(evs_g),
                )
            )
        return result

    # ------------------------------------------------------------------- helpers
    @staticmethod
    def events_from_dicts(rows: Iterable[dict[str, Any]]) -> list[RiskEvent]:
        out = []
        for r in rows:
            out.append(
                RiskEvent(
                    id=str(r["id"]),
                    event_type=str(r["event_type"]),
                    started_at=float(r["started_at"]),
                    ended_at=None if r.get("ended_at") is None else float(r["ended_at"]),
                    confidence=float(r.get("confidence", 1.0)),
                    quality=float(r.get("quality", r.get("quality_score", 1.0))),
                    severity=r.get("severity"),
                    source=str(r.get("source", "client_ai")),
                )
            )
        return out

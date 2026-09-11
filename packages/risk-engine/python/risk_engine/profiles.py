"""Загрузка профилей чувствительности и каталога событий.

Канонические файлы: ``packages/risk-engine/profiles.json`` и
``packages/contracts/events.json``. Путь можно переопределить переменными
окружения ``RISK_ENGINE_PROFILES`` и ``PROCTORING_EVENT_CATALOG`` (Docker).
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path
from typing import Any

_HERE = Path(__file__).resolve()


def _candidates(env: str, *rel: str) -> list[Path]:
    out: list[Path] = []
    if os.environ.get(env):
        out.append(Path(os.environ[env]))
    # monorepo: packages/risk-engine/python/risk_engine/profiles.py -> packages/
    packages_dir = _HERE.parents[3]
    out.append(packages_dir.joinpath(*rel))
    # копия внутри пакета, если установлен вне монорепозитория
    out.append(_HERE.parent / "data" / rel[-1])
    return out


def _read_json(env: str, *rel: str) -> dict[str, Any]:
    for p in _candidates(env, *rel):
        if p.is_file():
            with p.open("r", encoding="utf-8") as fh:
                return json.load(fh)
    raise FileNotFoundError(f"Не найден файл {rel[-1]} (env {env})")


@lru_cache(maxsize=1)
def load_profiles_document() -> dict[str, Any]:
    return _read_json("RISK_ENGINE_PROFILES", "risk-engine", "profiles.json")


@lru_cache(maxsize=1)
def event_catalog() -> dict[str, Any]:
    return _read_json("PROCTORING_EVENT_CATALOG", "contracts", "events.json")


@lru_cache(maxsize=1)
def _event_index() -> dict[str, dict[str, Any]]:
    return {e["type"]: e for e in event_catalog()["events"]}


def signal_for_event_type(event_type: str) -> str | None:
    e = _event_index().get(event_type)
    return e["signal"] if e else None


def family_for_event_type(event_type: str) -> str | None:
    e = _event_index().get(event_type)
    return e["family"] if e else None


def category_for_event_type(event_type: str) -> str:
    e = _event_index().get(event_type)
    return e["category"] if e else "academic"


def default_severity_for_event_type(event_type: str) -> str:
    e = _event_index().get(event_type)
    return e["severity"] if e else "medium"


RULE_VERSION: str = load_profiles_document().get("rule_version", "rules-unknown")


@dataclass(frozen=True)
class SignalSpec:
    name: str
    category: str
    saturation_seconds: float
    confirmation_seconds: float


@dataclass(frozen=True)
class RiskProfile:
    """Версионированный набор весов и порогов (ТЗ §15: version id, дата, автор)."""

    id: str
    version: str
    name: str
    created_at: str
    author: str
    window_seconds: float
    decay_tau_seconds: float
    smoothing_alpha: float
    min_quality: float
    confirmation_multiplier: float
    weights: dict[str, float]
    technical_weights: dict[str, float]
    gammas: dict[tuple[str, str], float]
    levels: dict[str, float]
    evidence_trigger: float
    incident_merge_gap_seconds: float
    severity_escalation_min_families: int
    evidence_pre_seconds: float
    evidence_post_seconds: float
    signals: dict[str, SignalSpec] = field(default_factory=dict)
    disabled_signals: frozenset[str] = frozenset()
    rule_version: str = RULE_VERSION

    def level_for(self, score: float) -> str:
        if score >= self.levels.get("high", 0.65):
            return "high"
        if score >= self.levels.get("medium", 0.35):
            return "medium"
        return "low"

    def weight(self, signal: str) -> float:
        if signal in self.disabled_signals:
            return 0.0
        return float(self.weights.get(signal, 0.0))

    def technical_weight(self, signal: str) -> float:
        return float(self.technical_weights.get(signal, 0.0))

    def signal_spec(self, signal: str) -> SignalSpec:
        return self.signals.get(signal, SignalSpec(signal, "academic", 10.0, 0.0))

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "version": self.version,
            "name": self.name,
            "created_at": self.created_at,
            "author": self.author,
            "rule_version": self.rule_version,
            "window_seconds": self.window_seconds,
            "decay_tau_seconds": self.decay_tau_seconds,
            "smoothing_alpha": self.smoothing_alpha,
            "min_quality": self.min_quality,
            "confirmation_multiplier": self.confirmation_multiplier,
            "weights": dict(self.weights),
            "technical_weights": dict(self.technical_weights),
            "gammas": [{"a": a, "b": b, "gamma": g} for (a, b), g in self.gammas.items()],
            "levels": dict(self.levels),
            "evidence_trigger": self.evidence_trigger,
            "incident_merge_gap_seconds": self.incident_merge_gap_seconds,
            "severity_escalation_min_families": self.severity_escalation_min_families,
            "evidence_pre_seconds": self.evidence_pre_seconds,
            "evidence_post_seconds": self.evidence_post_seconds,
            "disabled_signals": sorted(self.disabled_signals),
        }


def _signals_from_doc(doc: dict[str, Any]) -> dict[str, SignalSpec]:
    return {
        name: SignalSpec(
            name=name,
            category=spec.get("category", "academic"),
            saturation_seconds=float(spec.get("saturation_seconds", 10)),
            confirmation_seconds=float(spec.get("confirmation_seconds", 0)),
        )
        for name, spec in doc.get("signals", {}).items()
    }


def profile_from_dict(
    data: dict[str, Any],
    *,
    signals: dict[str, SignalSpec] | None = None,
    disabled_signals: set[str] | None = None,
) -> RiskProfile:
    """Собирает профиль из словаря (в т.ч. Custom-профиль из БД ``ai_profiles``)."""
    doc = load_profiles_document()
    base_signals = signals or _signals_from_doc(doc)
    gammas: dict[tuple[str, str], float] = {}
    for g in data.get("gammas", []):
        a, b = sorted((g["a"], g["b"]))
        gammas[(a, b)] = float(g["gamma"])
    return RiskProfile(
        id=str(data.get("id", "custom")),
        version=str(data.get("version", "custom-0")),
        name=str(data.get("name", "Custom")),
        created_at=str(data.get("created_at", "")),
        author=str(data.get("author", "")),
        window_seconds=float(data.get("window_seconds", 120)),
        decay_tau_seconds=float(data.get("decay_tau_seconds", 30)),
        smoothing_alpha=float(data.get("smoothing_alpha", 0.3)),
        min_quality=float(data.get("min_quality", 0.3)),
        confirmation_multiplier=float(data.get("confirmation_multiplier", 1.0)),
        weights={k: float(v) for k, v in data.get("weights", {}).items()},
        technical_weights={k: float(v) for k, v in data.get("technical_weights", {}).items()},
        gammas=gammas,
        levels={k: float(v) for k, v in data.get("levels", {"medium": 0.35, "high": 0.65}).items()},
        evidence_trigger=float(data.get("evidence_trigger", 0.3)),
        incident_merge_gap_seconds=float(data.get("incident_merge_gap_seconds", 20)),
        severity_escalation_min_families=int(data.get("severity_escalation_min_families", 2)),
        evidence_pre_seconds=float(data.get("evidence_pre_seconds", 8)),
        evidence_post_seconds=float(data.get("evidence_post_seconds", 8)),
        signals=base_signals,
        disabled_signals=frozenset(disabled_signals or data.get("disabled_signals", []) or []),
        rule_version=str(doc.get("rule_version", RULE_VERSION)),
    )


def load_profile(name: str = "balanced", *, disabled_signals: set[str] | None = None) -> RiskProfile:
    """Профили Low / Balanced / Strict; Custom строится через ``profile_from_dict``."""
    doc = load_profiles_document()
    key = name.lower()
    if key == "custom":
        key = "balanced"
    if key not in doc["profiles"]:
        raise KeyError(f"Неизвестный профиль риска: {name}")
    return profile_from_dict(doc["profiles"][key], disabled_signals=disabled_signals)

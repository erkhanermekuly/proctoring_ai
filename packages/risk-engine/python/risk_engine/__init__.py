"""Risk Engine — объяснимая мультимодальная оценка риска (ТЗ §15).

R(t) = clip( Σ w_i·s_i(t)·q_i(t) + Σ γ_ij·s_i(t)·s_j(t), 0, 1 )

Принципы (ТЗ §1, §15):
* единичный сигнал не является доказанным нарушением;
* низкое качество снижает confidence, а не повышает риск;
* технические события отделены от academic risk;
* итоговый risk не является простой суммой событий;
* каждая версия правил и весов имеет version id, дату, автора.
"""

from .engine import (
    Contribution,
    IncidentGroup,
    Interaction,
    RiskEngine,
    RiskEvent,
    RiskResult,
    RiskSnapshot,
)
from .profiles import (
    RULE_VERSION,
    RiskProfile,
    event_catalog,
    load_profile,
    load_profiles_document,
    profile_from_dict,
    signal_for_event_type,
)

__all__ = [
    "Contribution",
    "IncidentGroup",
    "Interaction",
    "RiskEngine",
    "RiskEvent",
    "RiskResult",
    "RiskSnapshot",
    "RiskProfile",
    "RULE_VERSION",
    "event_catalog",
    "load_profile",
    "load_profiles_document",
    "profile_from_dict",
    "signal_for_event_type",
]

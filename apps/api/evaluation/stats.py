"""Rates with their counts and one-sided bounds. No dependency beyond the standard library."""

import math
import random
from collections import defaultdict
from collections.abc import Callable, Iterable, Sequence
from dataclasses import asdict, dataclass
from typing import Any

BOOTSTRAP_ROUNDS = 2000


def binomial_cdf(errors: int, trials: int, rate: float) -> float:
    """P(X <= errors)."""
    if rate <= 0:
        return 1.0
    if rate >= 1:
        return 1.0 if errors >= trials else 0.0
    logs = [
        math.lgamma(trials + 1)
        - math.lgamma(k + 1)
        - math.lgamma(trials - k + 1)
        + k * math.log(rate)
        + (trials - k) * math.log1p(-rate)
        for k in range(errors + 1)
    ]
    top = max(logs)
    return min(1.0, math.exp(top) * math.fsum(math.exp(value - top) for value in logs))


def upper_bound(errors: int, trials: int, confidence: float = 0.95) -> float:
    """Exact (Clopper-Pearson) one-sided upper bound of an error rate."""
    if trials <= 0 or errors >= trials:
        return 1.0
    low, high = errors / trials, 1.0
    for _ in range(60):
        middle = (low + high) / 2
        if binomial_cdf(errors, trials, middle) > 1 - confidence:
            low = middle
        else:
            high = middle
    return high


def needed_trials(limit: float, errors: int = 0, confidence: float = 0.95) -> int:
    """The smallest number of trials that can show a rate below ``limit`` with ``errors``."""
    trials = errors + 1
    while upper_bound(errors, trials, confidence) > limit:
        trials = max(trials + 1, int(trials * 1.02))
    while trials > errors + 1 and upper_bound(errors, trials - 1, confidence) <= limit:
        trials -= 1
    return trials


@dataclass(frozen=True)
class Rate:
    errors: int
    trials: int
    people: int
    value: float | None
    upper: float  # what a criterion is compared with

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)


def rate(
    outcomes: Iterable[tuple[str, bool]], confidence: float = 0.95, seed: int = 20261222
) -> Rate:
    """``outcomes``: (participant, is it an error). Attempts of one person are alike, so the exact
    bound, which takes them for independent, is not enough: people are resampled as well and the
    larger of the two bounds is used."""
    by_person: dict[str, list[bool]] = defaultdict(list)
    for person, error in outcomes:
        by_person[person].append(error)
    totals = [(sum(values), len(values)) for _, values in sorted(by_person.items())]
    errors, trials = sum(e for e, _ in totals), sum(n for _, n in totals)
    if not trials:
        return Rate(0, 0, 0, None, 1.0)
    bound = upper_bound(errors, trials, confidence)
    if errors and len(totals) > 1:
        generator = random.Random(seed)  # noqa: S311 - resampling, not a secret
        values = []
        for _ in range(BOOTSTRAP_ROUNDS):
            drawn = generator.choices(totals, k=len(totals))
            values.append(sum(e for e, _ in drawn) / sum(n for _, n in drawn))
        values.sort()
        bound = max(bound, values[min(len(values) - 1, math.ceil(confidence * len(values)) - 1)])
    return Rate(errors, trials, len(totals), errors / trials, bound)


def percentile(values: Sequence[float], share: float) -> float | None:
    """Nearest rank: a value that was really measured."""
    ordered = sorted(values)
    return ordered[max(0, math.ceil(share * len(ordered)) - 1)] if ordered else None


def edit_distance(left: Sequence, right: Sequence) -> int:
    previous = list(range(len(right) + 1))
    for row, item in enumerate(left, start=1):
        current = [row]
        for column, other in enumerate(right, start=1):
            current.append(
                min(
                    previous[column] + 1,
                    current[column - 1] + 1,
                    previous[column - 1] + (item != other),
                )
            )
        previous = current
    return previous[-1]


def grouped(rows: Iterable, key: Callable) -> dict:
    found: dict[Any, list] = defaultdict(list)
    for row in rows:
        found[key(row)].append(row)
    return dict(sorted(found.items(), key=lambda item: str(item[0])))

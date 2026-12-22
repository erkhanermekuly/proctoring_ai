"""The approved protocol: thresholds and criteria are fixed before the test set is opened.

The protocol is a JSON file (template: ``python -m evaluation template``). The test runs only with
a complete and approved protocol made for this test set, and once: the journal next to the
protocol remembers what the set was opened with, and another protocol is refused. New thresholds
need new people.
"""

import hashlib
import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from evaluation.stats import Rate, needed_trials

THRESHOLDS = ("match", "live", "attack")
# apcer and attack_admitted apply to every kind of attack separately.
CRITERIA = ("not_admitted", "bpcer", "fnmr", "fmr", "apcer", "attack_admitted")
JOURNAL = "test-set.journal.jsonl"


class ProtocolError(Exception):
    """The test may not run with this protocol."""


def template() -> dict[str, Any]:
    return dict(
        title="T04, server identity check of HYBRID_IDENTITY",
        engine=None,
        pad=None,
        thresholds=dict.fromkeys(THRESHOLDS),
        confidence=0.95,
        # The upper bound of each rate must not exceed the value.
        criteria=dict.fromkeys(CRITERIA),
        minimum=dict(people=None, attacks_of_each_kind=None),
        attack_kinds=[],
        test_set=None,
        approved=[],
    )


def problems(protocol: dict[str, Any]) -> list[str]:
    found = [
        f"thresholds.{name}: not set"
        for name in THRESHOLDS
        if not _share(protocol.get("thresholds", {}).get(name))
    ]
    if not found and protocol["thresholds"]["attack"] > protocol["thresholds"]["live"]:
        found.append("thresholds: attack is above live")
    found += [
        f"criteria.{name}: not set"
        for name in CRITERIA
        if not _share(protocol.get("criteria", {}).get(name))
    ]
    found += [
        f"minimum.{name}: not set"
        for name in ("people", "attacks_of_each_kind")
        if not _positive(protocol.get("minimum", {}).get(name))
    ]
    if not 0.8 <= (protocol.get("confidence") or 0) < 1:
        found.append("confidence: 0.8 or more")
    found += [
        f"{name}: not set" for name in ("engine", "pad", "test_set") if not protocol.get(name)
    ]
    if not protocol.get("attack_kinds"):
        found.append("attack_kinds: not set")
    signed = protocol.get("approved") or []
    if not signed or any(not all(x.get(k) for k in ("name", "role", "date")) for x in signed):
        found.append("approved: name, role and date of those who approved it")
    return found


def _share(value: Any) -> bool:
    return isinstance(value, int | float) and not isinstance(value, bool) and 0 <= value <= 1


def _positive(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


def digest(protocol: dict[str, Any]) -> str:
    text = json.dumps(protocol, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(text.encode()).hexdigest()


def open_test_set(
    protocol: dict[str, Any], test_set: str, versions: dict[str, str], folder: Path
) -> str:
    """Checks everything that must be settled before the test and records that the set is open."""
    found = problems(protocol)
    if not found:
        found += [
            f"{name}: the protocol approves {protocol[name]}, the trial would run {version}"
            for name, version in versions.items()
            if protocol[name] != version
        ]
        if protocol["test_set"] != test_set:
            found.append("test_set: the protocol was approved for another set")
    if found:
        raise ProtocolError("\n".join(found))
    return open_once(protocol, test_set, folder)


def open_once(protocol: dict[str, Any], test_set: str, folder: Path) -> str:
    """Records the protocol a test set is opened with; another one is refused afterwards."""
    signature = digest(protocol)
    journal = folder / JOURNAL
    lines = journal.read_text().splitlines() if journal.exists() else []
    opened = [json.loads(line) for line in lines]
    if any(item["test_set"] == test_set and item["protocol"] != signature for item in opened):
        raise ProtocolError(
            "the test set was already opened with another protocol: "
            "thresholds chosen after that need new participants"
        )
    row = dict(test_set=test_set, protocol=signature, at=datetime.now(UTC).isoformat())
    with journal.open("a", encoding="utf-8") as output:
        output.write(json.dumps(row) + "\n")
    return signature


def verdicts(protocol: dict[str, Any], found: dict[str, Rate]) -> list[dict[str, Any]]:
    """PASS only when the upper bound is within the limit and there was enough data."""
    kinds = {key.split(":", 1)[1] for key in found if ":" in key}
    result = []
    for name in CRITERIA:
        limit = protocol["criteria"][name]
        by_kind = name in ("apcer", "attack_admitted")
        keys = (
            [f"{name}:{kind}" for kind in sorted({*protocol["attack_kinds"], *kinds})]
            if by_kind
            else [name]
        )
        for key in keys:
            measured = found.get(key) or Rate(0, 0, 0, None, 1.0)
            enough = (
                measured.trials >= protocol["minimum"]["attacks_of_each_kind"]
                if by_kind
                else measured.people >= protocol["minimum"]["people"]
            )
            verdict = "PASS" if measured.upper <= limit else "FAIL"
            result.append(
                dict(
                    criterion=key,
                    limit=limit,
                    **measured.as_dict(),
                    verdict=verdict if enough else "NOT_ENOUGH_DATA",
                )
            )
    return result


def sizes(limits: tuple[float, ...] = (0.01, 0.02, 0.05, 0.1), confidence: float = 0.95) -> list:
    """How many trials show that a rate is below a limit when 0, 1 or 3 errors happen."""
    return [
        dict(limit=limit, **{f"errors_{n}": needed_trials(limit, n, confidence) for n in (0, 1, 3)})
        for limit in limits
    ]

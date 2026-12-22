"""Individual SQL pilot only. A participant has one primary observation.

`python -m app.studies.analysis export.json` recomputes the report of a saved export and
compares it with the stored one: the same rows must give the same figures and hashes.
"""

import json
import math
import sys
from fractions import Fraction

import numpy as np

from app.studies.bank import digest

# The closed list of export columns: codes, groups, scores and gaps. No names, accounts,
# session identifiers, answer texts, timestamps or media.
EXPORT_COLUMNS = (
    "code",
    "arm",
    "language",
    "level",
    "status",
    "prediction",
    "missing",
    "practice_missing",
    "followup_missing",
    "K",
    "correct",
    "valid",
    "session",
    "D",
    "practical",
    "dialogue_seconds",
    "clarifications",
    "voice",
    "input_deviations",
    "question_deviations",
    "disagreements",
    "outcome",
    "first",
    "second",
    "feedback",
    "used",
    "repeat_opened",
    "repeat_day",
    "repeat",
)


def wilson(x, n):
    p = x / n
    z = 1.95996398454
    mid = (p + z * z / (2 * n)) / (1 + z * z / n)
    radius = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / (1 + z * z / n)
    return mid - radius, mid + radius


def recommendation_effect(rows):
    """Complete-case day-30 score difference, by assignment, adjusted for arm and baseline."""
    assigned = [r for r in rows if r.get("feedback") in {"GENERAL", "TARGET"}]
    complete = [r for r in assigned if None not in (r.get("practical"), r.get("repeat"))]
    out = dict(
        assigned=len(assigned),
        complete=len(complete),
        missing=len(assigned) - len(complete),
        by_assignment={},
        effect_points=None,
        ci95=None,
        method="OLS adjusted for initial practical score and arm; asymptotic HC3 interval",
    )
    for mode in ("GENERAL", "TARGET"):
        n = sum(r["feedback"] == mode for r in assigned)
        observed = sum(r["feedback"] == mode for r in complete)
        out["by_assignment"][mode] = dict(assigned=n, complete=observed, missing=n - observed)
    if not complete:
        return out
    arms = sorted({r["arm"] for r in complete})
    baseline = [r["practical"] for r in complete]
    # A constant baseline contributes no information beyond the intercept.
    min_baseline, max_baseline = min(baseline), max(baseline)
    design = np.array(
        [
            [
                1,
                r["feedback"] == "TARGET",
                *([r["practical"]] if min_baseline != max_baseline else []),
                *(r["arm"] == arm for arm in arms[1:]),
            ]
            for r in complete
        ],
        dtype=float,
    )
    n, k = design.shape
    if n <= k or np.linalg.matrix_rank(design) < k:
        return out
    y = np.array([r["repeat"] for r in complete], dtype=float)
    inverse = np.linalg.pinv(design)
    beta = inverse @ y
    out["effect_points"] = float(beta[1])
    leverage = np.sum(design * inverse.T, axis=1)
    if np.any(1 - leverage < 1e-10):
        return out
    residual = (y - design @ beta) / (1 - leverage)
    radius = 1.95996398454 * float(np.linalg.norm(inverse[1] * residual))
    out["ci95"] = [float(beta[1]) - radius, float(beta[1]) + radius]
    return out


def report(rows):
    if len({r["code"] for r in rows}) != len(rows):
        raise ValueError("DUPLICATE")
    result = {"delta_pp": None, "ci95": None, "n": len(rows)}
    result["recommendation"] = recommendation_effect(rows)
    rates = {}
    for arm in "ABC":
        group = [r for r in rows if r["arm"] == arm]
        pairs = [
            (r["prediction"], r["outcome"])
            for r in group
            if r["prediction"] is not None and r["outcome"] is not None
        ]
        n = len(pairs)
        fp = pairs.count((True, False))
        fn = pairs.count((False, True))
        result[arm] = dict(
            total=len(group),
            full=n,
            missing=len(group) - n,
            fp=fp,
            fn=fn,
            errors=fp + fn,
            rate=(fp + fn) / n if n else None,
        )
        if n:
            rates[arm] = Fraction(fp + fn, n)
    if "C" in rates and "B" in rates:
        c, b = rates["C"], rates["B"]

        def bounds(a):
            return wilson(result[a]["errors"], result[a]["full"])

        cl, cu = bounds("C")
        bl, bu = bounds("B")
        result.update(
            delta_pp=float(100 * (c - b)),
            ci95=[
                100 * (float(c - b) - math.hypot(c - cl, bu - b)),
                100 * (float(c - b) + math.hypot(cu - c, b - bl)),
            ],
        )
    rated = [(r["first"], r["second"]) for r in rows if r.get("second") is not None]
    result.update(agreement=None, kappa=None)
    if rated:
        a = sum(x == y for x, y in rated) / len(rated)
        p, q = [sum(v) / len(rated) for v in zip(*rated, strict=True)]
        e = p * q + (1 - p) * (1 - q)
        result.update(agreement=a, kappa=(a - e) / (1 - e) if e < 1 else None)
    result["languages"] = {}
    for language in ("ru", "kk"):
        subset = [r for r in rows if r.get("language") == language]
        full = [r for r in subset if None not in (r["prediction"], r["outcome"])]
        result["languages"][language] = (
            dict(
                n=len(subset),
                full=len(full),
                errors=sum(r["prediction"] != r["outcome"] for r in full),
            )
            if len(full) >= 5 and len(subset) - len(full) not in range(1, 5)
            else None
        )
    if "B" in rates and "A" in rates:
        result["fixed_minus_test_pp"] = float(100 * (rates["B"] - rates["A"]))
    if result["C"]["total"] and result["B"]["total"]:

        def extreme(arm, all_errors):
            g = result[arm]
            return Fraction(g["errors"] + (g["missing"] if all_errors else 0), g["total"])

        result["missing_bounds_pp"] = [
            float(100 * (extreme("C", False) - extreme("B", True))),
            float(100 * (extreme("C", True) - extreme("B", False))),
        ]
    return result


def same(left, right):
    """Equal figures; floats may differ in the last digits between numeric libraries."""
    if isinstance(left, dict) and isinstance(right, dict):
        return left.keys() == right.keys() and all(same(left[k], right[k]) for k in left)
    if isinstance(left, list) and isinstance(right, list):
        return len(left) == len(right) and all(map(same, left, right))
    if isinstance(left, bool) or isinstance(right, bool) or left is None or right is None:
        return left is right
    if isinstance(left, int | float) and isinstance(right, int | float):
        return math.isclose(left, right, rel_tol=1e-9, abs_tol=1e-9)
    return left == right


def verify(export):
    """Recompute a saved export. Returns the checks that failed; an empty list reproduces it."""
    rows = export["rows"]
    failed = []
    extra = sorted({key for row in rows for key in row} - set(EXPORT_COLUMNS))
    if extra:
        failed.append("columns:" + ",".join(extra))
    # The file is the one that was exported: rows, then rows with the stored figures.
    if digest(rows) != export["hash"]:
        failed.append("hash")
    if digest([export["protocol"], rows, export["stats"]]) != export["report_hash"]:
        failed.append("report_hash")
    # The same rows give the same figures.
    if not same(json.loads(json.dumps(report(rows))), export["stats"]):
        failed.append("stats")
    return failed


def main(argv=None):
    paths = sys.argv[1:] if argv is None else argv
    if len(paths) != 1:
        print("usage: python -m app.studies.analysis export.json", file=sys.stderr)
        return 2
    with open(paths[0], encoding="utf-8") as source:
        export = json.load(source)
    # The export command answers with the dataset inside its receipt.
    export = export.get("dataset", export)
    failed = verify(export)
    stats = export["stats"]
    print(
        json.dumps(
            dict(
                reproduced=not failed,
                failed=failed,
                rows=len(export["rows"]),
                delta_pp=stats.get("delta_pp"),
                ci95=stats.get("ci95"),
                recommendation=stats.get("recommendation"),
            ),
            ensure_ascii=False,
            indent=2,
        )
    )
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())

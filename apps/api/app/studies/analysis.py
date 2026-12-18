"""Individual SQL pilot only. A participant has one primary observation."""

import math
from fractions import Fraction

import numpy as np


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

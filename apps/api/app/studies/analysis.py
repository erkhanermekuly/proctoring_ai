"""Individual SQL pilot only. A participant has one primary observation."""

import math
from fractions import Fraction


def wilson(x, n):
    p = x / n
    z = 1.95996398454
    mid = (p + z * z / (2 * n)) / (1 + z * z / n)
    radius = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / (1 + z * z / n)
    return mid - radius, mid + radius


def report(rows):
    if len({r["code"] for r in rows}) != len(rows):
        raise ValueError("DUPLICATE")
    result = {"delta_pp": None, "ci95": None, "n": len(rows)}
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

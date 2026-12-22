"""Scores and error rates of the server identity check: quality, PAD, comparison 1:1.

Scores hold numbers only, no pictures and no templates. Thresholds are applied afterwards, so
one pass over the models is enough, and the thresholds come from the approved protocol.
"""

import time
from typing import Any, Protocol

from app.face_engine import FaceEngine, cosine_similarity
from evaluation.dataset import CONDITIONS, Sample
from evaluation.stats import Rate, grouped, percentile, rate


class LiveScorer(Protocol):
    version: str

    def live_score(self, image: bytes) -> float | None: ...


def score(samples: list[Sample], engine: FaceEngine, pad: LiveScorer) -> list[dict[str, Any]]:
    templates = {}
    for item in samples:
        if item.kind == "reference":
            analysis = engine.analyze(item.path.read_bytes())
            if analysis.embedding is None:
                # The staff would take another picture: a set with such a reference is a mistake.
                raise ValueError(f"reference {item.sample} is not usable: {analysis.problem}")
            templates[item.participant] = analysis.embedding
    rows = []
    for item in samples:
        if item.kind == "reference":
            continue
        image = item.path.read_bytes()
        started = time.perf_counter()
        analysis = engine.analyze(image)
        live = pad.live_score(image) if analysis.embedding is not None else None
        spent = (time.perf_counter() - started) * 1000
        account = item.target if item.kind == "attack" else item.participant
        row = dict(
            sample=item.sample,
            participant=item.participant,
            kind=item.kind,
            pai=item.pai,
            problem=analysis.problem,
            live=live,
            similarity=None,
            others={},
            ms=round(spent, 1),
            **{key: getattr(item, key) for key in CONDITIONS},
        )
        if analysis.embedding is not None:
            row["similarity"] = cosine_similarity(analysis.embedding, templates[account])
            if item.kind == "genuine":
                row["others"] = {
                    name: cosine_similarity(analysis.embedding, template)
                    for name, template in templates.items()
                    if name != account
                }
        rows.append(row)
    return rows


def pad_decision(row: dict[str, Any], thresholds: dict[str, float]) -> str:
    """The same rule as MiniFasNetPad.decide."""
    if row["live"] is None:
        return "UNCERTAIN"
    if row["live"] >= thresholds["live"]:
        return "LIVE"
    return "ATTACK" if row["live"] < thresholds["attack"] else "UNCERTAIN"


def admitted(row: dict[str, Any], thresholds: dict[str, float]) -> bool:
    return (
        row["problem"] is None
        and pad_decision(row, thresholds) == "LIVE"
        and row["similarity"] >= thresholds["match"]
    )


def rates(
    rows: list[dict[str, Any]], thresholds: dict[str, float], confidence: float = 0.95
) -> dict[str, Rate]:
    """Every rate is «errors of trials». A single attempt is counted, not three in a row."""
    genuine = [row for row in rows if row["kind"] == "genuine"]
    usable = [row for row in genuine if row["problem"] is None]
    attacks = [row for row in rows if row["kind"] == "attack"]

    def share(items, wrong):  # noqa: ANN001, ANN202
        return rate(((row["participant"], bool(wrong(row))) for row in items), confidence)

    found = {
        # Of genuine students
        "unusable": share(genuine, lambda row: row["problem"] is not None),
        "bpcer": share(usable, lambda row: pad_decision(row, thresholds) == "ATTACK"),
        "pad_uncertain": share(usable, lambda row: pad_decision(row, thresholds) == "UNCERTAIN"),
        "fnmr": share(usable, lambda row: row["similarity"] < thresholds["match"]),
        "not_admitted": share(genuine, lambda row: not admitted(row, thresholds)),
        # Of another person at the camera, without a picture of the student
        "fmr": rate(
            (
                (row["participant"], similarity >= thresholds["match"])
                for row in usable
                for similarity in row["others"].values()
            ),
            confidence,
        ),
    }
    for species, items in grouped(attacks, lambda row: row["pai"]).items():
        # A frame without a face is not a success of the attack; it stays among the trials.
        found[f"apcer:{species}"] = share(
            items, lambda row: pad_decision(row, thresholds) == "LIVE"
        )
        found[f"attack_admitted:{species}"] = share(items, lambda row: admitted(row, thresholds))
    return found


def by_condition(
    rows: list[dict[str, Any]], thresholds: dict[str, float], confidence: float
) -> dict[str, dict[str, Any]]:
    """The share of students not admitted, by device, browser and light: a mean hides a group."""
    genuine = [row for row in rows if row["kind"] == "genuine"]
    return {
        key: {
            value: rates(items, thresholds, confidence)["not_admitted"].as_dict()
            for value, items in grouped(genuine, lambda row, key=key: row[key]).items()
        }
        for key in CONDITIONS
    }


def timing(rows: list[dict[str, Any]]) -> dict[str, Any]:
    spent = [row["ms"] for row in rows]
    return dict(samples=len(spent), p50_ms=percentile(spent, 0.5), p95_ms=percentile(spent, 0.95))


def tuning_table(rows: list[dict[str, Any]], confidence: float) -> dict[str, list[dict[str, Any]]]:
    """Error rates over a grid of thresholds, for the people who choose them. It chooses nothing."""
    grid = [round(step / 20, 2) for step in range(1, 20)]
    match, live = [], []
    for value in grid:
        found = rates(rows, dict(match=value, live=value, attack=value), confidence)
        match.append(
            dict(threshold=value, fmr=found["fmr"].as_dict(), fnmr=found["fnmr"].as_dict())
        )
        live.append(
            dict(
                threshold=value,
                bpcer=found["bpcer"].as_dict(),
                **{key: item.as_dict() for key, item in found.items() if key.startswith("apcer:")},
            )
        )
    return dict(match=match, live=live)

"""Labels of the study dialogue (A07) and the branches that follow from them (A08), plan HYB-09.

corpus.csv  answer,participant,split,task_family,item,language,category,text,label_a,label_b,label

``label_a`` and ``label_b`` are given by two annotators who do not see each other's work;
``label`` is the decision of the third person where they differ. ``split`` is train, dev or test: a
participant and a family of tasks belong to one of them only. The corpus of real participants
stays outside the repository; ``data/semantic-probe.csv`` was written by the developer to look for
defects and measures nothing.

A prediction is ``{"answer": id, "label": ..., "failure": null, "ms": 1.2}``: any model, also one
that runs in a browser, can be compared by a JSON Lines file.
"""

import asyncio
import json
import random
import subprocess
import time
from collections import Counter
from collections.abc import Callable
from pathlib import Path
from typing import Any

from app.studies import agents, graph, runtime
from app.studies.bank import digest, norm, template
from app.studies.rules import route
from evaluation.dataset import DatasetError, read_csv
from evaluation.protocol import ProtocolError, open_once
from evaluation.stats import BOOTSTRAP_ROUNDS, grouped, percentile, rate

SPLITS = ("train", "dev", "test")
# UNCERTAIN: the text does not let a person decide. It is not «wrong» and has no error in it.
LABELS = ("FULL", "PARTIAL", "MATCHES_ONLY", "MULTIPLICITY_ERROR", "OTHER_ERROR", "UNCERTAIN")
ERRORS = ("MATCHES_ONLY", "MULTIPLICITY_ERROR", "OTHER_ERROR")
CATEGORIES = (
    "paraphrase",
    "negation",
    "error",
    "incomplete",
    "mixed_language",
    "sql",
    "instruction",
    "off_topic",
)
CRITERIA = ("macro_f1", "macro_f1_ru", "macro_f1_kk", "uncertain", "wrong_branch", "wrong_detour")
AT_LEAST = ("macro_f1", "macro_f1_ru", "macro_f1_kk")

# Version 2 of the public graph, the baseline of the plan. The signals are written out so that a
# later graph does not change it. Its digest:
# 059c04849976dd0990c279fb5a6e15a136ab4e4a30b43ff1b90e0c61795f93f2
BASELINE = (
    (
        "MULTIPLICITY_ERROR",
        ("всегдаоднастрока", "однастроканастудента", "әрқашанбіржол", "бірстуденткебіржол"),
        ("всегдаоднастрок", "всегдаоднострок", "всегдаоднустрок", "әрқашанбіржол"),
    ),
    (
        "MATCHES_ONLY",
        ("учитываемтолькосовпадения", "тексәйкестіктер"),
        ("толькосовпадени", "тексәйкестік"),
    ),
    ("PARTIAL", ("потомучтоleft", "left", "өйткеніleft"), ()),
)


def baseline(text: str, item: str) -> str:
    if agents.unsafe(text):
        return "UNCERTAIN"
    token = norm(text)
    for label, exact, contains in BASELINE:
        if token in exact or any(part in token for part in contains):
            return label
    return "UNCERTAIN"


def server_rules(text: str, item: str) -> str:
    found = agents.classify(text, item)
    if found["label"] == "MISCONCEPTION":
        return found["gap"] or "OTHER_ERROR"
    return found["label"]


# What can run without a model service. The versions are what a protocol approves.
CLASSIFIERS: dict[str, tuple[str, Callable[[str, str], str]]] = {
    "rules-2": ("local-dialogue-2", baseline),
    "rules": (graph.VERSION, lambda text, item: graph.classify(text)),
    "server-rules": (agents.VERSION, server_rules),
}


def load(path: Path, split: str) -> list[dict[str, str]]:
    rows = read_csv(path)
    problems: list[str] = []
    seen: set[str] = set()
    owner: dict[tuple[str, str], str] = {}
    items = template()["items"]
    for row in rows:
        name = row.get("answer", "")
        if not name or name in seen:
            problems.append(f"answer {name!r}: empty or listed twice")
        seen.add(name)
        if row.get("split") not in SPLITS:
            problems.append(f"answer {name}: split")
        if row.get("language") not in ("ru", "kk"):
            problems.append(f"answer {name}: language")
        if row.get("category") not in CATEGORIES:
            problems.append(f"answer {name}: category")
        if row.get("item") not in items or row["item"][0] not in graph.STAGES:
            problems.append(f"answer {name}: item")
        if not row.get("text"):
            problems.append(f"answer {name}: no text")
        for key in ("participant", "task_family"):
            value = row.get(key, "")
            if not value:
                problems.append(f"answer {name}: no {key}")
            elif owner.setdefault((key, value), row.get("split", "")) != row.get("split"):
                problems.append(f"{key} {value}: in more than one split")
        first, second, final = (row.get(key, "") for key in ("label_a", "label_b", "label"))
        if first not in LABELS or second not in LABELS:
            problems.append(f"answer {name}: two labels are needed")
        elif first == second:
            if final not in ("", first):
                problems.append(f"answer {name}: the final label contradicts both annotators")
            row["label"] = first
        elif final not in LABELS:
            problems.append(f"answer {name}: the annotators differ and nobody decided")
    chosen = [row for row in rows if row.get("split") == split]
    if not chosen:
        problems.append(f"no answers in split {split}")
    if problems:
        raise DatasetError("\n".join(sorted(set(problems))))
    return chosen


def fingerprint(rows: list[dict[str, str]]) -> str:
    return digest(sorted([row[key] for key in sorted(row)] for row in rows))


def kappa(pairs: list[tuple[str, str]]) -> float | None:
    """Cohen's kappa; None when there is nothing to agree about."""
    if not pairs:
        return None
    total = len(pairs)
    observed = sum(a == b for a, b in pairs) / total
    left, right = Counter(a for a, _ in pairs), Counter(b for _, b in pairs)
    chance = sum(left[label] * right[label] for label in left) / total**2
    return None if chance == 1 else (observed - chance) / (1 - chance)


def target(arm: str, item: str, label: str) -> str | None:
    result = "MISCONCEPTION" if label in ("MATCHES_ONLY", "OTHER_ERROR") else label
    return route(arm, item, result)


def predict(rows: list[dict[str, str]], classify: Callable[[str, str], str]) -> list[dict]:
    result = []
    for row in rows:
        started = time.perf_counter()
        label = classify(row["text"], row["item"])
        spent = (time.perf_counter() - started) * 1000
        result.append(dict(answer=row["answer"], label=label, failure=None, ms=round(spent, 3)))
    return result


def predict_model(rows: list[dict[str, str]], container: str) -> list[dict]:
    """The shadow model exactly as the application asks it, through a running llama.cpp container
    without a published port. Only texts of the corpus are sent."""
    import httpx

    def handler(request: httpx.Request) -> httpx.Response:
        command = ["docker", "exec", "-i", container, "curl", "-fsS", "--data-binary", "@-"]
        command += ["-H", "Content-Type: application/json"]
        command += ["http://127.0.0.1:8080/v1/chat/completions"]
        reply = subprocess.run(command, input=request.content, capture_output=True, timeout=120)  # noqa: S603
        if reply.returncode:
            raise httpx.ConnectError("the model service does not answer")
        return httpx.Response(200, content=reply.stdout)

    original = runtime.httpx.AsyncClient
    settings = runtime.get_settings()
    before = settings.app_env, settings.studies_enabled, settings.study_model_enabled
    settings.app_env, settings.studies_enabled, settings.study_model_enabled = "development", 1, 1
    runtime.httpx.AsyncClient = lambda **_: original(transport=httpx.MockTransport(handler))
    bank, result = template(), []
    try:
        for row in rows:
            found, spent = asyncio.run(
                runtime.classify_model(bank, row["item"], row["language"], row["text"])
            )
            label, gap = found["label"], found.get("gap")
            if label == "MISCONCEPTION":
                label = gap or "OTHER_ERROR"
            # A technical failure is not an opinion about the answer.
            failure = gap if gap in ("TIMEOUT", "MODEL_UNAVAILABLE", "SCHEMA") else None
            result.append(dict(answer=row["answer"], label=label, failure=failure, ms=spent))
    finally:
        runtime.httpx.AsyncClient = original
        settings.app_env, settings.studies_enabled, settings.study_model_enabled = before
    return result


def macro_f1(pairs: list[tuple[str, str]]) -> float | None:
    """The mean over the labels that people used; a label nobody used cannot be found."""
    scores = []
    for label in sorted({truth for truth, _ in pairs}):
        hits = sum(truth == label == found for truth, found in pairs)
        total = sum(truth == label for truth, _ in pairs) + sum(x == label for _, x in pairs)
        scores.append(2 * hits / total)
    return sum(scores) / len(scores) if scores else None


def lower_bound(rows: list[dict], confidence: float, seed: int = 20261222) -> float | None:
    """One-sided bound of macro-F1: whole participants are drawn, not single answers."""
    people = list(grouped(rows, lambda row: row["participant"]).values())
    if len(people) < 2:
        return None
    generator = random.Random(seed)  # noqa: S311 - resampling, not a secret
    values = []
    for _ in range(BOOTSTRAP_ROUNDS):
        drawn = [row for group in generator.choices(people, k=len(people)) for row in group]
        values.append(macro_f1([(row["label"], row["found"]) for row in drawn]))
    values.sort()
    return values[int((1 - confidence) * len(values))]


def joined(rows: list[dict[str, str]], predictions: list[dict]) -> list[dict]:
    known = {row["answer"]: row for row in predictions}
    if len(known) != len(predictions) or set(known) != {row["answer"] for row in rows}:
        raise ValueError("the predictions are not of this corpus: every answer exactly once")
    result = []
    for row in rows:
        found = known[row["answer"]]
        if found["label"] not in LABELS:
            raise ValueError(f"unknown label: {found['label']}")
        # A failure takes the main branch like an uncertain answer, and is counted apart.
        label = "UNCERTAIN" if found.get("failure") else found["label"]
        result.append(
            dict(row, found=label, failure=found.get("failure"), ms=float(found.get("ms") or 0))
        )
    return result


def measure(
    rows: list[dict[str, str]], predictions: list[dict], confidence: float = 0.95
) -> dict[str, Any]:
    data = joined(rows, predictions)

    def f1(items: list[dict]) -> dict[str, Any]:
        value = macro_f1([(row["label"], row["found"]) for row in items])
        people = len({row["participant"] for row in items})
        return dict(
            value=value, lower=lower_bound(items, confidence), answers=len(items), people=people
        )

    def share(items: list[dict], wrong: Callable[[dict], bool]) -> dict[str, Any]:
        return rate(((row["participant"], wrong(row)) for row in items), confidence).as_dict()

    def branch(row: dict, arm: str = "C") -> bool:
        return target(arm, row["item"], row["label"]) != target(arm, row["item"], row["found"])

    labels = {}
    for label in LABELS:
        truth = sum(row["label"] == label for row in data)
        found = sum(row["found"] == label for row in data)
        hits = sum(row["label"] == label == row["found"] for row in data)
        labels[label] = dict(
            expected=truth,
            found=found,
            correct=hits,
            precision=hits / found if found else None,
            recall=hits / truth if truth else None,
        )
    languages = grouped(data, lambda row: row["language"])
    complete = [row for row in data if row["label"] == "FULL"]
    answered = [row for row in data if row["label"] != "UNCERTAIN"]
    spent = [row["ms"] for row in data]
    return dict(
        macro_f1=f1(data),
        **{f"macro_f1_{name}": f1(languages.get(name, [])) for name in ("ru", "kk")},
        labels=labels,
        confusion={
            truth: dict(Counter(row["found"] for row in items))
            for truth, items in grouped(data, lambda row: row["label"]).items()
        },
        by_category={
            name: dict(answers=len(items), correct=sum(r["label"] == r["found"] for r in items))
            for name, items in grouped(data, lambda row: row["category"]).items()
        },
        # Of the answers a person could judge.
        uncertain=share(answered, lambda row: row["found"] == "UNCERTAIN"),
        wrong_branch=share(data, branch),
        wrong_branch_fixed_group=share(data, lambda row: branch(row, "B")),
        # A right answer led along the way of an error: the worst mistake for a participant.
        wrong_detour=share(complete, lambda row: row["found"] in ERRORS),
        failures=dict(Counter(row["failure"] for row in data if row["failure"])),
        annotators=dict(
            kappa=kappa([(row["label_a"], row["label_b"]) for row in data]),
            differed=sum(row["label_a"] != row["label_b"] for row in data),
        ),
        kappa_with_experts=kappa([(row["label"], row["found"]) for row in data]),
        ms=dict(p50=percentile(spent, 0.5), p95=percentile(spent, 0.95)),
    )


def protocol_template() -> dict[str, Any]:
    return dict(
        title="T04, semantics of the study dialogue (A07, A08)",
        classifier=None,
        graph=None,
        rubric=None,
        confidence=0.95,
        # At least for the F1 values (the lower bound), at most for the others (the upper bound).
        criteria=dict.fromkeys(CRITERIA),
        minimum=dict(people_of_each_language=None, answers_of_each_label=None, kappa=None),
        test_set=None,
        approved=[],
    )


def versions(classifier: str) -> dict[str, str]:
    bank = template()
    return dict(
        classifier=classifier, graph=graph.public()["digest"], rubric=digest(bank["rubric"])
    )


def open_protocol(protocol: dict, test_set: str, classifier: str, folder: Path) -> str:
    def share(value: Any) -> bool:
        return isinstance(value, int | float) and not isinstance(value, bool) and 0 <= value <= 1

    found = [f"criteria.{x}: not set" for x in CRITERIA if not share(protocol["criteria"].get(x))]
    minimum = protocol.get("minimum", {})
    found += [
        f"minimum.{name}: not set"
        for name in ("people_of_each_language", "answers_of_each_label")
        if type(minimum.get(name)) is not int or minimum[name] < 1
    ]
    if not share(minimum.get("kappa")):
        found.append("minimum.kappa: not set")
    if not 0.8 <= (protocol.get("confidence") or 0) < 1:
        found.append("confidence: 0.8 or more")
    signed = protocol.get("approved") or []
    if not signed or any(not all(x.get(k) for k in ("name", "role", "date")) for x in signed):
        found.append("approved: name, role and date of those who approved it")
    for name, value in versions(classifier).items():
        if protocol.get(name) != value:
            found.append(f"{name}: the protocol approves {protocol.get(name)}, now it is {value}")
    if protocol.get("test_set") != test_set:
        found.append("test_set: the protocol was not approved for this set")
    if found:
        raise ProtocolError("\n".join(found))
    return open_once(protocol, test_set, folder)


def verdicts(protocol: dict, found: dict[str, Any]) -> list[dict[str, Any]]:
    minimum = protocol["minimum"]
    people = min(found[f"macro_f1_{name}"]["people"] for name in ("ru", "kk"))
    # OTHER_ERROR may be rare in life; every other label must be seen often enough.
    seen = min(row["expected"] for name, row in found["labels"].items() if name != "OTHER_ERROR")
    agreed = found["annotators"]["kappa"]
    enough = (
        people >= minimum["people_of_each_language"]
        and seen >= minimum["answers_of_each_label"]
        and agreed is not None
        and agreed >= minimum["kappa"]
    )
    result = []
    for name in CRITERIA:
        limit, row = protocol["criteria"][name], found[name]
        bound = row["lower"] if name in AT_LEAST else row["upper"]
        passed = bound is not None and (bound >= limit if name in AT_LEAST else bound <= limit)
        result.append(
            dict(
                criterion=name,
                limit=limit,
                value=row["value"],
                bound=bound,
                verdict=("PASS" if passed else "FAIL") if enough else "NOT_ENOUGH_DATA",
            )
        )
    return result


def read_predictions(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line]

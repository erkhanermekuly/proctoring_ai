"""Versioned transition graph of the study dialogue (plan P0-09).

The browser classifies a confirmed answer and proposes the next step; the server checks the
proposal against this graph and issues the permitted item. The public part of the graph is
shipped to the browser (`apps/web/src/studies/dialogueGraph.json`, written by
`python -m app.studies.graph`). It holds no item identifiers, no group and no reference
answers: the signals are the documented RU/KK misconception and partial-answer fixtures of
`rules.label` and `agents.classify`. Which variant of the next task a participant gets is
decided by the server alone.

Run `python -m app.studies.graph --check` to compare the shipped file with this module.
"""

import json
import sys
from pathlib import Path

from app.studies.bank import digest, norm
from app.studies.rules import (
    CLAUSE_BREAK,
    DENIAL_IN_CLAUSE,
    DENIAL_IN_SENTENCE,
    SENTENCE_BREAK,
    denied,
    route,
)

# 3: a denied signal is UNCERTAIN («не всегда одна строка»). Version 2, which took it for the
# error, stays in evaluation/semantics.py as the baseline of the trials (plan HYB-09).
VERSION = "local-dialogue-3"
STAGES = ("E", "A", "T")
# FULL is absent on purpose: recognising a complete answer needs the reference, and the
# reference stays on the server. A complete answer and an unknown one take the same branch.
LABELS = ("MULTIPLICITY_ERROR", "MATCHES_ONLY", "PARTIAL", "UNCERTAIN")
DEFAULT = "UNCERTAIN"
KINDS = ("MAIN", "CLARIFICATION")
CLARIFICATIONS_PER_STAGE = 1
# Checked in this order; the first match wins. Tokens are normalised (see `norm`).
SIGNALS = (
    dict(
        label="MULTIPLICITY_ERROR",
        exact=["всегдаоднастрока", "однастроканастудента", "әрқашанбіржол", "бірстуденткебіржол"],
        contains=["всегдаоднастрок", "всегдаоднострок", "всегдаоднустрок", "әрқашанбіржол"],
    ),
    dict(
        label="MATCHES_ONLY",
        exact=["учитываемтолькосовпадения", "тексәйкестіктер"],
        contains=["толькосовпадени", "тексәйкестік"],
    ),
    dict(label="PARTIAL", exact=["потомучтоleft", "left", "өйткеніleft"], contains=[]),
)
WEB_DIR = Path(__file__).resolve().parents[3] / "web" / "src" / "studies"
WEB_COPY = WEB_DIR / "dialogueGraph.json"
WEB_CASES = WEB_DIR / "dialogueGraph.cases.json"
# Synthetic answers both classifiers must label alike (browser test: classifyAnswer.test.ts).
CASES = (
    "Всегда одна строка",
    "ВСЕГДА  ОДНА—СТРОКА!",
    "Мне кажется, всегда одну строку вернёт",
    "всегда_одно_строковый результат",
    "Одна строка на студента",
    "Әрқашан бір жол",
    "ӘРҚАШАН БІР ЖОЛ шығады",
    "Бір студентке бір жол",
    "Не всегда одна строка",
    "Неверно, что всегда одна строка",
    "Нельзя сказать: всегда одна строка!",
    "Всегда одна строка, даже если совпадений нет",
    "Ответ не простой. Всегда одна строка",
    "Всегда одна строка? Нет, не всегда одна строка",
    "Әрқашан бір жол емес",
    "Әрқашан бір жол деген қате",
    "не только совпадения",
    "тек сәйкестік емес, сол жақ та қалады",
    "Учитываем только совпадения",
    "нужны только совпадения из обеих таблиц",
    "Тек сәйкестіктер",
    "тек сәйкестік қана",
    "Потому что LEFT",
    "left",
    "ＬＥＦＴ",
    " L.E.F.T ",
    "Өйткені LEFT",
    "потому что left join",
    "LEFT сохраняет строку с NULL",
    "LEFT жолды NULL мәнімен сақтайды",
    "Левая таблица сохраняется, справа NULL",
    "и\u0306 — всегда одна строка",
    "3 строки: две у Анны и одна у Даны",
    "SELECT t.id, COUNT(c.id) FROM t LEFT JOIN c ON c.t_id = t.id GROUP BY t.id",
    "не знаю",
    "да",
    "42",
    "",
    "   ",
    "🙂",
)


def node(item):
    """Public position of an item: its stage and whether it is a clarification."""
    return dict(stage=item[0], kind="CLARIFICATION" if item.endswith("-C") else "MAIN")


def _rule_label(label):
    return "MISCONCEPTION" if label == "MATCHES_ONLY" else label


def step(kind, label):
    """Next step for a label at a node, derived from `rules.route` (the same for B and C)."""
    if kind not in KINDS or label not in LABELS:
        raise ValueError("UNKNOWN_STEP")
    target = route("B", "E01" if kind == "MAIN" else "E01-C", _rule_label(label))
    return "CLARIFY" if target.endswith("-C") else "ADVANCE"


def classify(text):
    """The label the shipped signals give to a confirmed answer; unknown text is UNCERTAIN."""
    from app.studies.agents import unsafe

    if unsafe(text):
        return DEFAULT
    token = norm(text)
    for signal in SIGNALS:
        found = [part for part in signal["contains"] if part in token]
        if token in signal["exact"]:
            found.append(token)
        if found:
            # The first signal decides, also when it is denied: no search for another error.
            return DEFAULT if all(denied(text, part) for part in found) else signal["label"]
    return DEFAULT


def public():
    body = dict(
        version=VERSION,
        normalization="NFKC, lower case, letters and digits only",
        stages=list(STAGES),
        labels=list(LABELS),
        default=DEFAULT,
        steps={kind: {label: step(kind, label) for label in LABELS} for kind in KINDS},
        clarifications_per_stage=CLARIFICATIONS_PER_STAGE,
        signals=[dict(signal) for signal in SIGNALS],
        denials=dict(
            clause=list(DENIAL_IN_CLAUSE),
            sentence=list(DENIAL_IN_SENTENCE),
            clause_break=CLAUSE_BREAK,
            sentence_break=SENTENCE_BREAK,
        ),
    )
    return dict(body, digest=digest(body))


def reference():
    """What a protocol freezes: the version and the digest of the approved graph."""
    graph = public()
    return dict(version=graph["version"], digest=graph["digest"])


def progress(answers):
    """Mandatory E, A, T actions and clarifications, counted apart from any practice limit."""
    dialogue = [node(row["item"]) for row in answers if row["item"][0] in STAGES]
    return dict(
        mandatory=[s for s in STAGES if any(n == dict(stage=s, kind="MAIN") for n in dialogue)],
        clarifications={
            s: sum(n == dict(stage=s, kind="CLARIFICATION") for n in dialogue) for s in STAGES
        },
    )


def rendered():
    return json.dumps(public(), ensure_ascii=False, indent=2) + "\n"


def rendered_cases():
    cases = [dict(text=text, label=classify(text)) for text in CASES]
    return json.dumps(dict(version=VERSION, cases=cases), ensure_ascii=False, indent=2) + "\n"


def main(argv):
    files = ((WEB_COPY, rendered()), (WEB_CASES, rendered_cases()))
    if "--check" in argv:
        stale = [
            path for path, text in files if not path.exists() or path.read_text("utf-8") != text
        ]
        for path in stale:
            print(f"{path} is out of date: run python -m app.studies.graph", file=sys.stderr)
        return 1 if stale else 0
    for path, text in files:
        path.write_text(text, encoding="utf-8")
        print(path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

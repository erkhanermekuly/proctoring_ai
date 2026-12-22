"""Pilot decisions never consume proctoring metadata."""

import re
from unicodedata import normalize

from app.studies.bank import item_valid, knowledge_items, norm

# A signal of an error inside a denial is not that error: «не всегда одна строка» is a right
# thought. The words are looked for in the clause of the signal, or anywhere in its sentence. Such
# an answer is UNCERTAIN and takes the main branch: the rules cannot tell what was meant.
DENIAL_IN_CLAUSE = ("не", "нет", "ни", "емес", "жоқ", "емеспін")
DENIAL_IN_SENTENCE = (
    "неверно",
    "неправильно",
    "неправда",
    "нельзя",
    "ошибочно",
    "ошибка",
    "қате",
    "болмайды",
)
SENTENCE_BREAK = ".!?\n"
CLAUSE_BREAK = SENTENCE_BREAK + ",;:"


def _parts(text, breaks):
    return re.split(f"[{re.escape(breaks)}]+", text)


def _words(text):
    return re.findall(r"[^\W_]+", text)


def denied(text, signal):
    """Whether the part of the answer that carries ``signal`` (a normalised token) is a denial."""
    text = normalize("NFKC", text).lower()

    def around(breaks):
        # A signal that itself crosses a break is judged by the whole answer.
        return [part for part in _parts(text, breaks) if signal in norm(part)] or [text]

    return any(
        word in words
        for breaks, words in (
            (CLAUSE_BREAK, DENIAL_IN_CLAUSE),
            (SENTENCE_BREAK, DENIAL_IN_SENTENCE),
        )
        for part in around(breaks)
        for word in _words(part)
    )


def label(text):
    # Only documented RU/KK fixtures. Unknown input falls back to the fixed route.
    token = norm(text)
    if token in {"потомучтоleft", "left", "өйткеніleft"}:
        return "PARTIAL"
    if token in {"всегдаоднастрока", "однастроканастудента", "әрқашанбіржол", "бірстуденткебіржол"}:
        return "MULTIPLICITY_ERROR"
    if token in {"учитываемтолькосовпадения", "тексәйкестіктер"}:
        return "MISCONCEPTION"
    if token in {"leftсохраняетстрокусnull", "leftжолдыnullмәніменсақтайды"}:
        return "FULL"
    return "UNCERTAIN"


def route(arm, item, result):
    if arm == "A":
        return None
    stage = item[0]
    if result == "PARTIAL" and not item.endswith("-C"):
        return stage + "01-C"
    adaptive = arm == "C" and (
        result == "MULTIPLICITY_ERROR" or (stage == "A" and result == "MISCONCEPTION")
    )
    return {"E": "A02" if adaptive else "A01", "A": "T02" if adaptive else "T01", "T": None}[stage]


def matches_key(text, key):
    """For the join question accept OUTER, but never collapse word boundaries."""

    def canonical(value):
        value = " ".join(value.casefold().strip().removesuffix(";").split())
        return "left join" if value == "left outer join" else value

    return canonical(text) == canonical(key)


def delivered_items(bank, language):
    """Knowledge items delivered to a participant: approved and valid for the language."""
    return [k for k in knowledge_items(bank) if item_valid(bank["items"][k], language)]


def knowledge_score(bank, language, answers):
    """Correct and valid counts for K. An item counts once, whatever was recorded after it."""
    first = {}
    for entry in answers:
        first.setdefault(entry["item"], entry["text"])
    valid = delivered_items(bank, language)
    correct = sum(k in first and matches_key(first[k], bank["items"][k]["key"]) for k in valid)
    return correct, len(valid)


def clean_sql(raw):
    # Restricted grammar for synthetic tasks. Fail closed on names, literals, metadata.
    # Consume comments in source order so a marker inside a line comment
    # cannot swallow the next SELECT clause. No literals in this exercise.
    sql = re.sub(r"--[^\r\n]*|/\*.*?\*/", " ", raw, flags=re.S)
    sql = " ".join(sql.split())
    if ";" in sql.removesuffix(";"):
        return None
    allowed = set(
        "select from as on and or not null is distinct left outer join group by order asc"
        " desc having count coalesce books loans book_id routes"
        " trips route_id id b l t r c n total".split()
    )
    if not re.fullmatch(r"[A-Za-z0-9_,.()=*;\s]+", sql) or not sql.lower().startswith("select "):
        return None
    if any(w.lower() not in allowed for w in re.findall("[a-zA-Z_]+", sql)):
        return None
    if re.search(r"\d{2,}", sql):
        return None
    return sql


def block(previous, arms):
    import secrets

    # Sample without replacement. Only the current (partial) block matters.
    start = len(previous) // len(arms) * len(arms)
    return secrets.choice([a for a in arms if a not in previous[start:]])


def predict(arm, correct, valid, scores, k):
    if arm not in ("A", "B", "C") or not 0 <= correct <= valid or not 0 <= k <= 100:
        raise ValueError
    out = dict(
        correct=correct,
        valid=valid,
        K=100 * correct / valid if valid else None,
        D=None,
        decision=None,
        missing=None,
    )
    if not valid:
        out["missing"] = "NO_VALID_ITEMS"
    elif arm == "A":
        out.update(decision=100 * correct >= valid * k, missing="SKIPPED_BY_DESIGN")
    elif scores is None or None in scores:
        out["missing"] = "TECHNICAL_" + "EAT"[scores.index(None)] if scores else "INSUFFICIENT"
    else:
        if len(scores) != 3 or any(type(v) is not int or v not in range(3) for v in scores):
            raise ValueError
        out.update(
            D=sum(scores),
            decision=100 * correct >= valid * k and sum(scores) >= 5 and min(scores) >= 1,
        )
    return out


def judge(decisions):
    if len(decisions) < 2:
        return None
    if decisions[0] == decisions[1]:
        return decisions[0]
    return decisions[2] if len(decisions) == 3 else None

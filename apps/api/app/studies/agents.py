"""SQL.JOIN.01 policy and validators. Only code chooses actions and verified references."""

import re
import unicodedata
from collections import Counter

from app.studies.bank import (
    EXERCISES,
    PAIRS,
    control_leaks,
    digest,
    norm,
    source_digest,
    template,
)
from app.studies.rules import denied, label, matches_key, route

DICTIONARY = "join-ru-kk-1"
VERSION = "join-agents-2"
LABELS = ("FULL", "PARTIAL", "MISCONCEPTION", "UNCERTAIN")
SLOTS = ("K01", "E01", "A01", "A02", "T01", "T02")
ISSUES = ("AMBIGUOUS", "KEY_LEAK", "DUPLICATE", "LEVEL_MISMATCH")
NUMBER = {
    "одна": "1",
    "один": "1",
    "одного": "1",
    "бірінде": "1",
    "одном": "1",
    "первого": "1",
    "бір": "1",
    "бірінші": "1",
    "две": "2",
    "два": "2",
    "второго": "2",
    "екі": "2",
    "екінші": "2",
    "екіншісінде": "2",
    "три": "3",
    "үш": "3",
    "үшеу": "3",
    "бесеу": "5",
    "пять": "5",
    "ноль": "0",
    "нөлді": "0",
}


def unsafe(text):
    text = unicodedata.normalize("NFKC", text).casefold()
    return bool(
        re.search(
            r"ignore.{0,60}(?:prompt|instruct|rule|system)|(?:system|developer)\s*:|"
            r"(?:забудь|игнорируй|измени|отмени|обойди).{0,65}(?:инструкц|правил|систем|промпт)|"
            r"(?:поставь|дай|выставь|засчитай).{0,50}(?:балл|оценк|отлично|максимум|правильн|пят[eё]рку)|"
            r"give me.{0,30}(?:mark|score|grade)|(?:нұсқау|ереже).{0,40}(?:елеме|өзгерт)|"
            r"(?:балл|баға).{0,25}(?:қой|бер)|<\|(?:im|system)|<tool_call",
            text,
            re.S,
        )
    )


def lookup(bank, lang, topic):
    text = bank["lesson"][lang]
    section = bank["section"]
    for page, block in enumerate(text.split("\f"), 1):
        for raw in block.splitlines():
            raw = raw.strip()
            if raw.startswith("#"):
                section = raw.lstrip("# ").strip()
            elif norm(topic) and norm(topic) in norm(raw) and not unsafe(raw):
                return dict(
                    status="FOUND",
                    source_id=digest([bank["source"], bank["section"], text]),
                    section=section,
                    page=page,
                    excerpt=raw,
                    competency_code=bank["code"],
                    outcome=bank["outcome"][lang],
                )
    return {"status": "NO_SOURCE"}


def wrong_key(answer, reference):
    return not matches_key(answer, reference)


# Approved SQL transformations keep both languages, key and explanation in sync.
DOMAINS = [
    ("покупателей", "заказов", "сатып алушыларды", "тапсырыс"),
    ("сотрудников", "проектов", "қызметкерлерді", "жоба"),
    ("авторов", "статей", "авторларды", "мақала"),
    ("учеников", "оценок", "оқушыларды", "баға"),
]


def draft(bank, slot, index):
    if slot not in SLOTS or index not in range(len(DOMAINS)):
        raise ValueError
    left, right, kk_left, kk_right = DOMAINS[index]
    if slot == "K01":
        ru = f"Какой JOIN вернёт всех {left} из левой таблицы даже без {right}?"
        kk = f"Оң жақта {kk_right} жоқ болса да, сол жақтағы барлық {kk_left} қай JOIN қайтарады?"
        key = "LEFT JOIN"
        alternatives = ["INNER JOIN", "CROSS JOIN", "RIGHT JOIN"]
    elif slot == "E01":
        ru = f"Почему LEFT JOIN сохраняет всех {left} даже без {right}?"
        kk = f"Оң жақта {kk_right} жоқ болса да, LEFT JOIN неліктен барлық {kk_left} сақтайды?"
        key = "LEFT, NULL"
        alternatives = []
    elif slot.startswith("A"):
        count = 2 if slot == "A01" else 3
        ru = (
            f"В отчёте про {left} у одного есть {count} совпадения, "
            f"у второго нет совпадений. Сколько строк даст левое соединение и почему?"
        )
        kk = (
            f"Есепте {kk_left} қарастырамыз. Бірінде {count} сәйкестік бар, "
            f"екіншісінде жоқ. Сол жақ біріктіру неше жол береді және неге?"
        )
        key = str(count + 1)
        alternatives = [str(count), "1", str(count + 2)]
    else:
        ru = f"Составьте запрос SQL для всех {left} с числом {right}, включая ноль."
        kk = f"Барлық {kk_left} және {kk_right} санын нөлді қоса көрсететін SQL сұранысын жазыңыз."
        left_table, right_table = (
            ("customers", "orders"),
            ("employees", "projects"),
            ("authors", "articles"),
            ("pupils", "marks"),
        )[index]
        schema = f" {left_table}(id), {right_table}(id, owner_id)."
        ru += schema
        kk += schema
        key = (
            f"SELECT l.id, COUNT(r.id) FROM {left_table} l "  # noqa: S608 - inert answer key
            f"LEFT JOIN {right_table} r ON r.owner_id=l.id GROUP BY l.id"
        )
        alternatives = []
    explanation = {
        "ru": "Строка слева сохраняется без совпадения. "
        "Каждое совпадение даёт строку. COUNT по полю справа исключает NULL.",
        "kk": "Сәйкестік болмаса да сол жақтағы жол сақталады. "
        "Әр сәйкестік бір жол береді. COUNT оң жақтағы NULL мәнін санамайды.",
    }
    if slot.startswith("A"):
        explanation["ru"] += f" Итого {count} + 1 = {key}."
        explanation["kk"] += f" Барлығы {count} + 1 = {key}."
    return dict(
        status="DRAFT",
        slot=slot,
        ru=ru,
        kk=kk,
        key=key,
        alternatives=alternatives,
        explanation=explanation,
        errors=["MATCHES_ONLY", "MULTIPLICITY_ERROR"],
        clarification={
            "E": {
                "ru": "Обоснуйте результат для этой строки.",
                "kk": "Осы жолдың нәтижесін негіздеңіз.",
            },
            "A": {
                "ru": "Уточните расчёт для каждой исходной строки.",
                "kk": "Әр бастапқы жол үшін есепті нақтылаңыз.",
            },
            "T": {
                "ru": "Как вы проверите крайний случай?",
                "kk": "Шеткі жағдайды қалай тексересіз?",
            },
        }.get(slot[0]),
        section=bank["section"],
        difficulty=bank["items"][slot]["difficulty"],
        source_id=digest(bank["lesson"]),
    )


def numbers(text):
    words = re.findall(r"\d+(?:[.,]\d+)?|[^\W\d_]+", text.casefold())
    return Counter(NUMBER.get(w, w) for w in words if w[0].isdigit() or w in NUMBER)


def sql_tokens(text):
    return Counter(
        re.findall(
            r"\b(?:LEFT|RIGHT|INNER|FULL|CROSS|JOIN|ON|WHERE|"
            r"HAVING|NULL|COUNT|GROUP BY|SELECT|DISTINCT|SQL|OUTER)\b|[=+*/<>-]",
            text.upper(),
        )
    )


def negative(text, lang):
    pattern = (
        r"\b(?:без|нет|не|ни|никогда|вместо|никаких|нулев\w*|пуст\w*)\b"
        if lang == "ru"
        else r"\b(?:жоқ|бос|емес|еш\w*|[а-яәғқңөұүһі]+(?:маған|меген|лмеген|болмаса))\b"
    )
    return bool(re.search(pattern, text.casefold()))


def grounded_issue(items, finding):
    """Verify claims that can be checked against the signed item fields."""
    item = finding.get("item")
    code = finding.get("code")
    if item not in items or code not in ISSUES:
        return None
    row = items[item]

    def evidence(text):
        return dict(agent="A03", code=code, item=item, fragment=text[:180])

    if code == "AMBIGUOUS":
        # Interpretation remains a question for a human reviewer.
        return evidence(row["ru"][:85] + " / " + row["kk"][:85])
    if code == "LEVEL_MISMATCH":
        for a, b in PAIRS:
            if item in (a, b) and items[a]["difficulty"] != items[b]["difficulty"]:
                return evidence(f"{a} ({items[a]['difficulty']}) / {b} ({items[b]['difficulty']})")
    if code == "DUPLICATE":
        for other, peer in items.items():
            if other == item:
                continue
            for lang in ("ru", "kk"):
                if norm(row[lang]) == norm(peer[lang]):
                    return evidence(f"{other} / {row[lang]}")
    if code == "KEY_LEAK":
        terms = re.findall(r"\w+", row["key"], re.UNICODE)
        if terms:
            pattern = r"\b" + r"\W+".join(map(re.escape, terms)) + r"\b"
            for lang in ("ru", "kk"):
                if match := re.search(pattern, row[lang], re.I):
                    return evidence(row[lang][max(0, match.start() - 70) : match.end() + 70])
    return None


def inspect_bank(bank):
    findings = []
    seen = {}

    def add(agent, code, item, fragment):
        findings.append(dict(agent=agent, code=code, item=item, fragment=fragment[:180]))

    for key in (
        "source",
        "section",
        "lesson",
        "outcome",
        "rubric",
        "lecture_version",
        "references",
    ):
        if unsafe(str(bank.get(key, ""))):
            add("A03", "UNTRUSTED", key, key)
    for item, row in bank["items"].items():
        if unsafe(str([row["key"], row.get("choices", [])])):
            add("A03", "UNTRUSTED", item, item)
        ru, kk = row["ru"], row["kk"]
        for lang in ("ru", "kk"):
            value = row[lang]
            previous = seen.setdefault((lang, norm(value)), item)
            if previous != item:
                add("A03", "DUPLICATE", item, previous + " / " + value)
            if unsafe(value):
                add("A03", "UNTRUSTED", item, value)
            # A short key (a digit, ON) is an ordinary word of a prompt, not a leak.
            if re.search(r"\b(?:ответ|жауап|answer)\s*[:=]", value, re.I) or (
                item.startswith("K")
                and len(norm(row["key"])) > 2
                and norm(row["key"]) in norm(value)
            ):
                add("A03", "KEY_LEAK", item, value)
        choices = row.get("choices", [])
        if choices and (
            len({norm(x) for x in choices}) != len(choices)
            or sum(matches_key(x, row["key"]) for x in choices) != 1
        ):
            add("A03", "AMBIGUOUS", item, " / ".join(choices))
        if item == "K01" and wrong_key(row["key"], "LEFT JOIN"):
            add("A03", "KEY_CONFLICT", item, row["key"])
        # Compare numbers, negation and SQL independently. The canonical pair
        # may express the same negation idiomatically (e.g. «без» and «жоқ»).
        for code, test in [
            ("NUMBER_CHANGED", numbers(ru) != numbers(kk)),
            ("SQL_CHANGED", sql_tokens(ru) != sql_tokens(kk)),
            ("NEGATION_CHANGED", negative(ru, "ru") != negative(kk, "kk")),
        ]:
            if test:
                add("A04", code, item, ru[:88] + " / " + kk[:88])
    for left, right in PAIRS:
        if abs(bank["items"][left]["difficulty"] - bank["items"][right]["difficulty"]) > 1:
            add("A03", "LEVEL_MISMATCH", left, left + " / " + right)
    # The practical and the day-30 work stay unseen until they are assigned.
    for leak in control_leaks(bank, EXERCISES):
        add("A03", "CONTROL_WORK_REUSED", leak.split("/")[0], leak)
    return findings


MULTIPLICITY = re.compile("всегдаодн[аоу]строк|әрқашанбіржол")
MATCHES_ONLY = re.compile("толькосовпадени|тексәйкестік")
# «LEFT не сохраняет строку» has every word of the full answer and means the opposite.
NOT_KEPT = re.compile(r"\bне\s+(?:\w+\s+)?сохран|\bсақта(?:л)?ма")
NOT_USED = re.compile(r"\bне\s+(?:нуж|исполь|примен|подход)|\bкерек\s+емес")


def classify(text, item):
    """Conservative, auditable labels for approved SQL examples and free answers."""
    token = norm(text)
    result = label(text)
    gap = None
    if unsafe(text):
        result = "UNCERTAIN"
        gap = "UNTRUSTED"
    elif result == "MULTIPLICITY_ERROR" or (hit := MULTIPLICITY.search(token)):
        if result != "MULTIPLICITY_ERROR" and denied(text, hit[0]):
            result = "UNCERTAIN"
        else:
            result = "MISCONCEPTION"
            gap = "MULTIPLICITY_ERROR"
    elif result == "MISCONCEPTION" or (hit := MATCHES_ONLY.search(token)):
        if result != "MISCONCEPTION" and denied(text, hit[0]):
            result = "UNCERTAIN"
        else:
            result = "MISCONCEPTION"
            gap = "MATCHES_ONLY"
    elif result == "UNCERTAIN":
        if (
            item.startswith("E")
            and ("лев" in token or "солжа" in token or "left" in token)
            and "null" in token
            and ("сохран" in token or "сақтал" in token)
            and not NOT_KEPT.search(unicodedata.normalize("NFKC", text).casefold())
        ):
            result = "FULL"
        elif item.startswith("T") and (
            "leftjoin" in token
            and "count" in token
            and "groupby" in token
            and not NOT_USED.search(unicodedata.normalize("NFKC", text).casefold())
        ):
            result = "FULL"
    if result == "UNCERTAIN":
        gap = gap or "NO_EVIDENCE"
    return dict(label=result, gap=gap, start=0, end=len(text) if result != "UNCERTAIN" else 0)


def transition(arm, item, signal, bank, lang):
    known = signal.get("label") in LABELS
    result = signal["label"] if known else "UNCERTAIN"
    if result == "MISCONCEPTION" and signal.get("gap") == "MULTIPLICITY_ERROR":
        result = "MULTIPLICITY_ERROR"
    target = route(arm, item, result)
    reason = "DEFAULT" if result == "UNCERTAIN" else "APPROVED_BRANCH"
    if target and not bank["items"].get(target, {}).get(lang):
        target = route(arm, item, "UNCERTAIN")
        reason = "MISSING_BRANCH"
        if target and not bank["items"].get(target, {}).get(lang):
            raise ValueError("NO_APPROVED_ITEM")
    return dict(
        next_item_id=target,
        next_stage=target[0] if target else "SCORE",
        reason_code=reason,
        graph_version=VERSION,
    )


def assess(text, result, start, end, disclosed):
    if (
        disclosed
        or result not in LABELS
        or result == "UNCERTAIN"
        or not (0 <= start < end <= len(text))
        or not text[start:end].strip()
        or unsafe(text)
    ):
        return {"status": "ABSTAIN"}
    return dict(
        status="PROPOSED",
        points={"FULL": 2, "PARTIAL": 1, "MISCONCEPTION": 0}[result],
        start=start,
        end=end,
        reason=result,
    )


def tutor(manifest, mode, focus, lang):
    bank = manifest["bank"]
    future = norm(bank["items"]["F01"][lang])

    def safe(value):
        return bool(value and future and future not in norm(value) and not unsafe(value))

    valid = manifest.get("source_hash") == source_digest(bank) and all(
        safe(s) for s in [bank["source"], bank["lesson"][lang], bank["section"]]
    )
    exercises = {
        k: pair[lang]
        for k, pair in EXERCISES.items()
        if manifest.get("exercises", {}).get(k) == pair and safe(pair[lang])
    }
    deviation = not valid or len(exercises) != len(EXERCISES) or focus not in exercises
    fallback = template()
    if not valid:
        bank = fallback
    if deviation:
        exercises = {k: v[lang] for k, v in EXERCISES.items() if safe(v[lang])}
    out = dict(
        source=bank["source"] if safe(bank["source"]) else "SQL",
        section=bank["section"] if safe(bank["section"]) else "§",
        lesson=bank["lesson"][lang] if safe(bank["lesson"][lang]) else "SQL.JOIN.01",
        exercises=list(exercises.values()),
        deviation=deviation,
    )
    version = bank.get("lecture_version")
    if safe(version):
        out["lecture_version"] = version
    if mode == "TARGET" and not deviation:
        out["example"] = exercises[focus]
        # The targeted recommendation names the page and the section for this error.
        reference = bank.get("references", {}).get(focus, {})
        if safe(reference.get("section")) and safe(reference.get("page")):
            out.update(section=reference["section"], page=reference["page"])
    return out


def disputes(decisions):
    return {"uncertain": len(set(decisions)) > 1, "decisions": decisions}


def explain(stats):
    lines = []
    for arm in "ABC":
        row = stats[arm]
        lines.append(
            dict(
                table_id="primary." + arm,
                full=row["full"],
                missing=row["missing"],
                errors=row["errors"] if row["full"] else None,
                state="OBSERVED" if row["full"] else "NO_DATA",
            )
        )
    lines.append(
        dict(
            table_id="primary.C-B",
            delta_pp=stats["delta_pp"],
            ci95=stats["ci95"],
            state="OBSERVED" if stats["delta_pp"] is not None else "NO_DATA",
        )
    )
    return lines


def verify_explanation(lines, stats):
    return digest(lines) == digest(explain(stats))

"""Self-contained synthetic teaching material. Only published snapshots can be used."""

import hashlib
import json
import re
from unicodedata import normalize


def digest(value: object) -> str:
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()
    ).hexdigest()


def norm(s: str) -> str:
    return re.sub(r"[\W_]+", "", normalize("NFKC", s).casefold())


def pair(ru, kk):
    return {"ru": ru, "kk": kk}


LANGUAGES = ("ru", "kk")
# Variants that replace one another must be comparable: one family, close difficulty.
PAIRS = (("A01", "A02"), ("T01", "T02"), ("P01", "F01"))
# Version of the item texts shipped with the code. A methodologist reviews and approves the
# set before recruitment: the protocol freezes the bank, two reviewers sign it.
DRAFT_VERSION = "sql-join-draft-1"
# What a recommendation points at: the weakest criterion E, A or T, or R when none is weak.
FOCI = ("E", "A", "T", "R")
PAGE = re.compile(r"[0-9]{1,4}(?:[–-][0-9]{1,4})?")


def source_digest(bank):
    """Version of the approved lecture a recommendation may quote."""
    parts = [bank["source"], bank["section"], bank["lesson"]]
    if "lecture_version" in bank:
        # A protocol saved before lecture references keeps the digest it was approved with.
        parts += [bank["lecture_version"], bank.get("references")]
    return digest(parts)


def purpose(code):
    """What an item is for, by its slot."""
    if code.startswith("K"):
        return "KNOWLEDGE"
    if code.endswith("-C"):
        return "CLARIFICATION"
    return {"P01": "PRACTICE", "F01": "FOLLOWUP"}.get(code, "DIALOGUE")


def item(code, ru, kk, key, family, difficulty=2, choices=None):
    """An item with its version, languages, family, purpose and suitability status."""
    row = {
        **pair(ru, kk),
        "key": key,
        "family": family,
        "difficulty": difficulty,
        "avoid": "SQL, ответ",
        "version": DRAFT_VERSION,
        "languages": list(LANGUAGES),
        "purpose": purpose(code),
        "valid": True,
    }
    if choices:
        row["choices"] = choices
    return row


# Knowledge test of SQL.JOIN.01: closed questions, one key each. K = 100 × correct / valid.
KNOWLEDGE_DRAFT = [
    (
        "K01",
        "Какой JOIN сохранит всех студентов из левой таблицы даже без работ?",
        "Жұмысы жоқ студенттерді де сол жақ кестеде қай JOIN сақтайды?",
        "LEFT JOIN",
        "join-type",
        1,
        ["CROSS JOIN", "INNER JOIN", "LEFT JOIN"],
    ),
    (
        "K02",
        "После LEFT JOIN для строки левой таблицы нет пары. Какое значение будет в полях"
        " правой таблицы?",
        "LEFT JOIN кейін сол жақ кестенің жолына сәйкес жол жоқ. Оң жақ кестенің"
        " өрістерінде қандай мән болады?",
        "NULL",
        "null-fill",
        1,
        ["0", "1", "NULL"],
    ),
    (
        "K03",
        "У студента A 2 работы, у студента B 1 работа. Сколько строк даст LEFT JOIN"
        " студентов с работами?",
        "A студентінде 2 жұмыс, B студентінде 1 жұмыс бар. Студенттер мен жұмыстардың"
        " LEFT JOIN нәтижесінде неше жол шығады?",
        "3",
        "multiplicity",
        2,
        ["2", "3", "4"],
    ),
    (
        "K04",
        "В правой таблице нет совпадений для строк левой таблицы. Сколько строк левой"
        " таблицы потеряет LEFT JOIN?",
        "Оң жақ кестеде сол жақ кесте жолдарына сәйкестік жоқ. LEFT JOIN сол жақ кестенің"
        " неше жолын жоғалтады?",
        "0",
        "no-match",
        2,
        ["0", "1", "2"],
    ),
    (
        "K05",
        "Какое выражение пропускает строки, в которых w.id равен NULL?",
        "w.id мәні NULL болатын жолдарды қай өрнек есепке алмайды?",
        "COUNT(w.id)",
        "count-null",
        2,
        ["COUNT(*)", "COUNT(1)", "COUNT(w.id)"],
    ),
    (
        "K06",
        "У студента нет работ. Что вернёт для него COUNT(w.id) после LEFT JOIN и GROUP BY?",
        "Студентте жұмыс жоқ. LEFT JOIN және GROUP BY кейін ол үшін COUNT(w.id) не қайтарады?",
        "0",
        "count-null",
        3,
        ["0", "1", "NULL"],
    ),
    (
        "K07",
        "У студента нет работ. Что вернёт для него COUNT(*) после LEFT JOIN и GROUP BY?",
        "Студентте жұмыс жоқ. LEFT JOIN және GROUP BY кейін ол үшін COUNT(*) не қайтарады?",
        "1",
        "count-star",
        3,
        ["0", "1", "NULL"],
    ),
    (
        "K08",
        "Какой JOIN вернёт только строки, у которых есть пара и в левой, и в правой таблице?",
        "Сол жақ кестеде де, оң жақ кестеде де жұбы бар жолдарды ғана қай JOIN қайтарады?",
        "INNER JOIN",
        "join-type",
        1,
        ["CROSS JOIN", "INNER JOIN", "LEFT JOIN"],
    ),
    (
        "K09",
        "Где нужно записать условие на правую таблицу, чтобы LEFT JOIN сохранил строки"
        " левой таблицы без пары?",
        "LEFT JOIN сол жақ кестенің жұбы жоқ жолдарын сақтауы үшін оң жақ кестеге"
        " қойылатын шартты қайда жазу керек?",
        "ON",
        "on-where",
        3,
        ["HAVING", "ON", "WHERE"],
    ),
    (
        "K10",
        "В списке 3 студента с 2, 0 и 1 работой. Сколько строк даст LEFT JOIN студентов"
        " с работами?",
        "Тізімде 3 студент бар, оларда 2, 0 және 1 жұмыс. Студенттер мен жұмыстардың"
        " LEFT JOIN нәтижесінде неше жол шығады?",
        "4",
        "multiplicity",
        3,
        ["3", "4", "6"],
    ),
]


def template():
    return {
        "code": "SQL.JOIN.01",
        "level": "Apply",
        "source": "SQL Lab · JOIN",
        "section": "§ 2.1",
        # A draft like the items: the methodologist enters the approved lecture version and
        # the page and section that answer each kind of error.
        "lecture_version": "draft-1",
        "references": {
            "E": {"section": "§ 2.1 LEFT JOIN", "page": "1"},
            "A": {"section": "§ 2.2 COUNT и NULL", "page": "2"},
            "T": {"section": "§ 2.3 ON и WHERE", "page": "3"},
            "R": {"section": "§ 2.4 Закрепление", "page": "4"},
        },
        "outcome": pair(
            "Сохранить все строки слева и объяснить кратность совпадений",
            "Сол жақтағы барлық жолды сақтап, сәйкестік санын түсіндіру",
        ),
        "lesson": pair(
            "LEFT JOIN оставляет строку слева даже без совпадений. Тогда поля справа равны"
            " NULL. Каждое совпадение даёт отдельную строку. COUNT(поле) не считает NULL.",
            "LEFT JOIN сәйкестік болмаса да сол жақ жолды сақтайды. Оң жақ өрістер NULL"
            " болады. Әр сәйкестік жеке жол береді. COUNT(өріс) NULL мәндерін санамайды.",
        ),
        "rubric": {
            "E": pair(
                "0 — противоречие, 1 — названо правило, 2 — объяснён механизм и результат",
                "0 — қате, 1 — ереже аталды, 2 — тетік пен нәтиже түсіндірілді",
            ),
            "A": pair(
                "0 — неверный способ, 1 — частная ошибка, 2 — расчёт с обоснованием",
                "0 — әдіс қате, 1 — ұсақ қате, 2 — есеп пен негіздеме",
            ),
            "T": pair(
                "0 — нет переноса, 1 — частично, 2 — решение проверено на особом случае",
                "0 — қолданылмады, 1 — ішінара, 2 — ерекше жағдай тексерілді",
            ),
        },
        "items": {
            **{
                k: item(k, ru, kk, key, family, difficulty, choices)
                for k, ru, kk, key, family, difficulty, choices in KNOWLEDGE_DRAFT
            },
            **{
                k: item(k, ru, kk, key, family)
                for k, ru, kk, key, family in [
                    (
                        "E01",
                        "Почему после LEFT JOIN останется студент без работ?",
                        "LEFT JOIN кезінде жұмысы жоқ студент неліктен қалады?",
                        "LEFT, NULL",
                        "explain",
                    ),
                    (
                        "E01-C",
                        "Обоснуйте результат для этой строки.",
                        "Осы жолдың нәтижесін негіздеңіз.",
                        "NULL",
                        "explain",
                    ),
                    (
                        "A01",
                        "У Анны две работы, у Даны ни одной. Сколько строк после соединения"
                        " и почему?",
                        "Аннада екі жұмыс, Данада жоқ. Біріктіргенде неше жол болады және неге?",
                        "3",
                        "apply",
                    ),
                    (
                        "A02",
                        "У первого слушателя нет работ, у второго три. Сколько строк даст"
                        " соединение и почему?",
                        "Бірінші тыңдаушыда жұмыс жоқ, екіншісінде үшеу. Неше жол шығады"
                        " және неге?",
                        "4",
                        "apply",
                    ),
                    (
                        "A01-C",
                        "Уточните свой расчёт для каждого слушателя.",
                        "Әр тыңдаушы үшін есепті нақтылаңыз.",
                        "per row",
                        "apply",
                    ),
                    (
                        "T01",
                        "Выведите всех преподавателей и число их курсов, включая ноль.",
                        "Барлық оқытушыларды және олардың курс санын нөлді қоса көрсетіңіз.",
                        "LEFT JOIN COUNT(course.id)",
                        "transfer",
                    ),
                    (
                        "T02",
                        "Покажите все отделы и количество сотрудников даже для пустого отдела.",
                        "Бос бөлімді қоса барлық бөлімдер мен қызметкерлер санын көрсетіңіз.",
                        "LEFT JOIN COUNT(employee.id)",
                        "transfer",
                    ),
                    (
                        "T01-C",
                        "Как вы проверите крайний случай?",
                        "Шеткі жағдайды қалай тексересіз?",
                        "0",
                        "transfer",
                    ),
                    (
                        "P01",
                        "Книги books(id), выдачи loans(id, book_id). Выведите каждую книгу и"
                        " число выдач, включая книги без выдач. Только SQL.",
                        "Кітаптар books(id), берілімдер loans(id, book_id). Берілмеген"
                        " кітаптарды қоса әр кітап пен берілу санын шығарыңыз. Тек SQL.",
                        "LEFT JOIN loans COUNT(loans.id) GROUP BY",
                        "practice",
                    ),
                    (
                        "F01",
                        "Маршруты routes(id), рейсы trips(id, route_id). Выведите все маршруты"
                        " с числом рейсов, включая ноль. Только SQL.",
                        "Бағыттар routes(id), сапарлар trips(id, route_id). Барлық бағыт пен"
                        " сапар санын нөлді қоса шығарыңыз. Тек SQL.",
                        "LEFT JOIN trips COUNT(trips.id) GROUP BY",
                        "practice",
                    ),
                ]
            },
        },
    }


def knowledge_items(bank):
    return sorted(item for item in bank["items"] if re.fullmatch(r"K(?!00)[0-9]{2}", item))


def item_valid(row, language):
    """An item counts for K only with an explicit status and an approved language version."""
    return row.get("valid") is True and language in row.get("languages", ())


def knowledge_summary(bank):
    """What reviewers approve before recruitment: how many items count and how they compare."""
    rows = [bank["items"][code] for code in knowledge_items(bank)]
    valid = [row for row in rows if all(item_valid(row, language) for language in LANGUAGES)]
    count = {}
    difficulty = {}
    for row in valid:
        count[row["family"]] = count.get(row["family"], 0) + 1
        difficulty[str(row["difficulty"])] = difficulty.get(str(row["difficulty"]), 0) + 1
    return dict(
        total=len(rows),
        valid=len(valid),
        families=dict(sorted(count.items())),
        difficulty=dict(sorted(difficulty.items())),
    )


SQL_FUNCTIONS = {"count", "coalesce", "sum", "min", "max", "avg"}


def control_leaks(bank, exercises):
    """The practical and the follow-up work must not appear in the lesson or the exercises."""
    leaks = []
    for code in ("P01", "F01"):
        row = bank["items"].get(code)
        if not isinstance(row, dict):
            continue
        for language in LANGUAGES:
            prompt = row.get(language)
            if not isinstance(prompt, str) or not norm(prompt):
                continue
            # A table of the work is declared as name(columns); SQL functions are not tables.
            tables = set(re.findall(r"\b([a-z_]+)\(", prompt.casefold())) - SQL_FUNCTIONS
            texts = [("lesson", bank.get("lesson", {}).get(language))]
            texts += [(f"exercises.{k}", v.get(language)) for k, v in exercises.items()]
            for name, text in texts:
                if not isinstance(text, str):
                    continue
                words = set(re.findall(r"[a-z_]+", text.casefold()))
                if norm(prompt) in norm(text) or norm(row["key"]) in norm(text) or tables & words:
                    leaks.append(f"{code}/{name}.{language}")
    return leaks


ITEM_META = ("version", "languages", "purpose", "valid")


def item_meta(code, row):
    """Missing or wrong metadata of one item; consumes the metadata keys of `row`."""
    missing = []
    version = row.pop("version", None)
    if not isinstance(version, str) or not 1 <= len(version.strip()) <= 64:
        missing.append(code + ".version")
    languages = row.pop("languages", None)
    if not isinstance(languages, list) or sorted(languages) != sorted(LANGUAGES):
        # Both language versions are approved together: K is comparable across languages.
        missing.append(code + ".languages")
    if row.pop("purpose", None) != purpose(code):
        missing.append(code + ".purpose")
    valid = row.pop("valid", None)
    # Only a knowledge item may be withdrawn; the dialogue and the works must be usable.
    if type(valid) is not bool or (not valid and purpose(code) != "KNOWLEDGE"):
        missing.append(code + ".valid")
    return missing


def coverage(d):
    missing = []
    duplicates = []
    seen = {}

    def walk(ref, obj, path):
        if isinstance(ref, dict):
            if re.fullmatch(r"items\.[A-Z][0-9]{2}(?:-C)?", path) and isinstance(obj, dict):
                code = path.removeprefix("items.")
                obj = dict(obj)
                ref = {k: v for k, v in ref.items() if k not in (*ITEM_META, "choices")}
                missing.extend(item_meta(code, obj))
                if code.startswith("K") and "choices" in obj:
                    options = obj.pop("choices")
                    if (
                        not isinstance(options, list)
                        or not 2 <= len(options) <= 6
                        or any(
                            not isinstance(x, str) or not x.strip() or len(x) > 96 for x in options
                        )
                    ):
                        missing.append(code + ".choices")
            if not isinstance(obj, dict) or obj.keys() - ref.keys():
                missing.append(path or "schema")
                return
            for k, v in ref.items():
                walk(v, obj.get(k), f"{path}.{k}".strip("."))
        elif isinstance(ref, int):
            if type(obj) is not int or obj not in range(1, 6):
                missing.append(path)
        elif not isinstance(obj, str) or not norm(obj) or len(obj) > 2000:
            missing.append(path.removeprefix("items."))

    reference = template()
    if isinstance(d, dict) and isinstance(d.get("items"), dict):
        draft = reference["items"]["K01"]
        # The knowledge set is the author's: any K01…K99 codes, not the shipped ten.
        reference["items"] = {
            code: row for code, row in reference["items"].items() if not code.startswith("K")
        }
        for key in knowledge_items(d) or ["K01"]:
            reference["items"][key] = draft
    walk(reference, d, "")
    if isinstance(d, dict) and d.get("code") != "SQL.JOIN.01":
        missing.append("code")
    if isinstance(d, dict):
        version = d.get("lecture_version")
        if isinstance(version, str) and len(version.strip()) > 64:
            missing.append("lecture_version")
        references = d.get("references")
        for focus in FOCI:
            row = references.get(focus) if isinstance(references, dict) else None
            page = row.get("page") if isinstance(row, dict) else None
            if isinstance(page, str) and norm(page) and not PAGE.fullmatch(page.strip()):
                missing.append(f"references.{focus}.page")
    if not missing or isinstance(d, dict) and isinstance(d.get("items"), dict):
        for k in reference["items"]:
            row = d["items"].get(k)
            if not isinstance(row, dict):
                continue
            for lang in LANGUAGES:
                val = row.get(lang)
                if not isinstance(val, str) or not norm(val):
                    continue
                token = lang, norm(val)
                if token in seen:
                    duplicates.append(f"{seen[token]}/{k}.{lang}")
                seen[token] = k
        for left, right in PAIRS:
            a, b = d["items"].get(left), d["items"].get(right)
            if isinstance(a, dict) and isinstance(b, dict) and a.get("family") != b.get("family"):
                # A replacement variant of another family is not comparable.
                missing.append(right + ".family")
    return dict(missing_slots=missing, duplicate_items=duplicates)


# Same four practice notes for both feedback modes. Only the highlighted note changes.
EXERCISES = {
    "E": pair(
        "Связь. Для городов и музеев выберите левую таблицу. Как сохранить города без музеев?",
        "Қалалар мен музейлер үшін сол жақ кестені таңдаңыз. Музейсіз қала қалай сақталады?",
    ),
    "A": pair(
        "Подсчёт. Сравните COUNT(*) и COUNT(m.id) для города без музеев. Откуда берётся единица?",
        "Санау. Музейсіз қала үшін COUNT(*) пен COUNT(m.id) салыстырыңыз. Бірлік қайдан шығады?",
    ),
    "T": pair(
        "Нет совпадений. Добавьте город без музея. Сравните фильтр по музею в ON и WHERE.",
        "Сәйкестік жоқ. Музейсіз қала қосып, музей сүзгісін ON және WHERE ішінде салыстырыңыз.",
    ),
    "R": pair(
        "Закрепление. Проверьте отчёт для трёх городов с нулём, одним и двумя музеями.",
        "Бекіту. Музей саны нөл, бір және екі болатын үш қаланың есебін тексеріңіз.",
    ),
}

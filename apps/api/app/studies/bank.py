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


def template():
    return {
        "code": "SQL.JOIN.01",
        "level": "Apply",
        "source": "SQL Lab · JOIN",
        "section": "§ 2.1",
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
            k: {**pair(ru, kk), "key": key, "family": k, "difficulty": 2, "avoid": "SQL, ответ"}
            for k, ru, kk, key in [
                (
                    "K01",
                    "Какой JOIN сохранит всех студентов из левой таблицы даже без работ?",
                    "Жұмысы жоқ студенттерді де сол жақ кестеде қай JOIN сақтайды?",
                    "LEFT JOIN",
                ),
                (
                    "E01",
                    "Почему после LEFT JOIN останется студент без работ?",
                    "LEFT JOIN кезінде жұмысы жоқ студент неліктен қалады?",
                    "LEFT, NULL",
                ),
                (
                    "E01-C",
                    "Обоснуйте результат для этой строки.",
                    "Осы жолдың нәтижесін негіздеңіз.",
                    "NULL",
                ),
                (
                    "A01",
                    "У Анны две работы, у Даны ни одной. Сколько строк после соединения и почему?",
                    "Аннада екі жұмыс, Данада жоқ. Біріктіргенде неше жол болады және неге?",
                    "3",
                ),
                (
                    "A02",
                    "У первого слушателя нет работ, у второго три. Сколько строк даст"
                    " соединение и почему?",
                    "Бірінші тыңдаушыда жұмыс жоқ, екіншісінде үшеу. Неше жол шығады және неге?",
                    "4",
                ),
                (
                    "A01-C",
                    "Уточните свой расчёт для каждого слушателя.",
                    "Әр тыңдаушы үшін есепті нақтылаңыз.",
                    "per row",
                ),
                (
                    "T01",
                    "Выведите всех преподавателей и число их курсов, включая ноль.",
                    "Барлық оқытушыларды және олардың курс санын нөлді қоса көрсетіңіз.",
                    "LEFT JOIN COUNT(course.id)",
                ),
                (
                    "T02",
                    "Покажите все отделы и количество сотрудников даже для пустого отдела.",
                    "Бос бөлімді қоса барлық бөлімдер мен қызметкерлер санын көрсетіңіз.",
                    "LEFT JOIN COUNT(employee.id)",
                ),
                (
                    "T01-C",
                    "Как вы проверите крайний случай?",
                    "Шеткі жағдайды қалай тексересіз?",
                    "0",
                ),
                (
                    "P01",
                    "Книги books(id), выдачи loans(id, book_id). Выведите каждую книгу и"
                    " число выдач, включая книги без выдач. Только SQL.",
                    "Кітаптар books(id), берілімдер loans(id, book_id). Берілмеген"
                    " кітаптарды қоса әр кітап пен берілу санын шығарыңыз. Тек SQL.",
                    "LEFT JOIN loans COUNT(loans.id) GROUP BY",
                ),
                (
                    "F01",
                    "Маршруты routes(id), рейсы trips(id, route_id). Выведите все маршруты"
                    " с числом рейсов, включая ноль. Только SQL.",
                    "Бағыттар routes(id), сапарлар trips(id, route_id). Барлық бағыт пен"
                    " сапар санын нөлді қоса шығарыңыз. Тек SQL.",
                    "LEFT JOIN trips COUNT(trips.id) GROUP BY",
                ),
            ]
        },
    }


def knowledge_items(bank):
    return sorted(item for item in bank["items"] if re.fullmatch(r"K(?!00)[0-9]{2}", item))


def coverage(d):
    missing = []
    duplicates = []
    seen = {}

    def walk(ref, obj, path):
        if isinstance(ref, dict):
            if re.fullmatch(r"items\.K[0-9]{2}", path) and isinstance(obj, dict):
                obj = dict(obj)
                # Historical single-item protocols lack per-item metadata.
                if path != "items.K01" or {"version", "purpose", "valid"} & obj.keys():
                    if type(obj.pop("valid", None)) is not bool:
                        missing.append(path + ".valid")
                    if obj.pop("purpose", None) != "KNOWLEDGE":
                        missing.append(path + ".purpose")
                    version = obj.pop("version", None)
                    if not isinstance(version, str) or not 1 <= len(version.strip()) <= 64:
                        missing.append(path + ".version")
            if (
                re.fullmatch(r"items\.K[0-9]{2}", path)
                and isinstance(obj, dict)
                and "choices" in obj
            ):
                options = obj["choices"]
                if (
                    not isinstance(options, list)
                    or not 2 <= len(options) <= 6
                    or any(not isinstance(x, str) or not x.strip() or len(x) > 96 for x in options)
                ):
                    missing.append(path.removeprefix("items.") + ".choices")
                obj = {k: v for k, v in obj.items() if k != "choices"}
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
        for key in knowledge_items(d):
            reference["items"][key] = reference["items"]["K01"]
    walk(reference, d, "")
    if isinstance(d, dict) and d.get("code") != "SQL.JOIN.01":
        missing.append("code")
    if not missing or isinstance(d, dict) and isinstance(d.get("items"), dict):
        for k in reference["items"]:
            row = d["items"].get(k)
            if not isinstance(row, dict):
                continue
            for lang in ("ru", "kk", "family"):
                val = row.get(lang)
                if not isinstance(val, str) or not norm(val):
                    continue
                token = lang, norm(val)
                if token in seen:
                    duplicates.append(f"{seen[token]}/{k}.{lang}")
                seen[token] = k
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

"""Демо-данные для стенда: учебные группы, студенты, банки вопросов и экзамены — ТОЛЬКО ДЛЯ СТЕНДОВ.

Работает через REST API от имени администратора (все проверки, права и аудит — как в UI), без
доступа к БД. Повторный запуск идемпотентен: существующие группы, пользователи, банки и экзамены
находятся по имени/почте/названию и не дублируются.

    DEMO_ADMIN_PASSWORD=... DEMO_STUDENT_PASSWORD=... \\
      python3 tests/demo/seed_demo.py --base-url https://localhost:5443 --insecure \\
        --admin-email admin@example.edu --teacher-email t@… --proctor-email p@… --also-student s@…

Создаёт банки «Базы данных», «Алгоритмы и структуры данных», «Қазақ тілі», «Компьютерные сети»
и четыре экзамена: два открыты сейчас (неделя), один откроется через двое суток, один — черновик;
преподаватель и проктор (если указаны) добавлены в персонал экзаменов. Студентов и группы по
умолчанию НЕ создаёт — преподаватель заводит своих студентов сам («Мои группы»). С флагом
``--with-students`` добавляются группы ВТиПО-23-1 и ВТиПО-23-2 (по 12 студентов, вход по
DEMO_STUDENT_PASSWORD, без обязательной смены пароля; эталон лица студент снимает при первом
входе), и опубликованные экзамены назначаются обеим группам.
"""

from __future__ import annotations

import argparse
import json
import os
import ssl
import sys
import urllib.error
import urllib.request
from datetime import UTC, datetime, timedelta

GROUPS = {
    "ВТиПО-23-1": [
        "Айгерим Нұрланқызы",
        "Дәурен Жақсылықов",
        "Аружан Серікқызы",
        "Нұрсұлтан Әбілов",
        "Мадина Оспанова",
        "Ерасыл Төлеуов",
        "Камила Бекова",
        "Алихан Сейітқали",
        "Жансая Мұратқызы",
        "Тимур Ким",
        "Анастасия Ли",
        "Бексұлтан Қайратұлы",
    ],
    "ВТиПО-23-2": [
        "Әсел Жұмабаева",
        "Арман Есенов",
        "Дана Қуанышқызы",
        "Ислам Нұрланұлы",
        "Томирис Байжанова",
        "Даниял Сағынтаев",
        "Карина Петрова",
        "Әлішер Мақсұтов",
        "Гүлназ Әміржанова",
        "Санжар Ахметов",
        "Ақбота Ерланқызы",
        "Мирас Тұрсынов",
    ],
}

_LETTERS = "абвгдеёжзийклмнопрстуфхцчшщъыьэюяәғқңөұүһі"
_LATIN = (
    "a b v g d e e zh z i i k l m n o p r s t u f kh ts ch sh sh _ y _ e yu ya a g k n o u u h i"
).split()
TRANSLIT = {
    letter: ("" if latin == "_" else latin) for letter, latin in zip(_LETTERS, _LATIN, strict=True)
}


def email_for(full_name: str) -> str:
    first, last = full_name.lower().split(" ", 1)
    t = lambda s: "".join(TRANSLIT.get(ch, ch) for ch in s if ch.isalnum())  # noqa: E731
    return f"{t(first)[0]}.{t(last)}@stud.example.edu"


def q(
    type_: str, prompt: str, *, options=None, correct=None, content=None, points: float = 1
) -> dict:
    return {
        "question_type": type_,
        "prompt": prompt,
        "options": [{"text": o} for o in (options or [])],
        "correct_answer": correct,
        "content": content,
        "points": points,
    }


BANKS = {
    "Базы данных": [
        q(
            "SINGLE_CHOICE",
            "Какая нормальная форма требует отсутствия транзитивных зависимостей "
            "неключевых атрибутов от ключа?",
            options=[
                "Первая (1НФ)",
                "Вторая (2НФ)",
                "Третья (3НФ)",
                "Нормальная форма Бойса — Кодда",
            ],
            correct=2,
        ),
        q(
            "MULTIPLE_CHOICE",
            "Какие из перечисленных команд относятся к DML?",
            options=["SELECT", "INSERT", "CREATE TABLE", "UPDATE", "GRANT"],
            correct=[0, 1, 3],
        ),
        q("TRUE_FALSE", "Первичный ключ таблицы может содержать значения NULL.", correct=False),
        q(
            "FILL_IN_THE_BLANK",
            "Оператор SQL для объединения строк двух таблиц по условию — ___ (одно слово).",
            correct="JOIN",
            content={"case_sensitive": False},
        ),
        q(
            "ORDERING",
            "Расположите предложения запроса SELECT в порядке их записи.",
            options=["WHERE", "SELECT", "ORDER BY", "FROM"],
            correct=[1, 3, 0, 2],
        ),
        q(
            "MATCHING",
            "Сопоставьте свойство транзакции (ACID) с его смыслом.",
            options=["Атомарность", "Изолированность", "Долговечность"],
            content={
                "targets": [
                    "Всё или ничего",
                    "Параллельные транзакции не мешают друг другу",
                    "Подтверждённые изменения не теряются",
                ]
            },
            correct=[0, 1, 2],
        ),
        q(
            "NUMERIC",
            "Сколько строк вернёт CROSS JOIN таблиц из 4 и 6 строк?",
            correct=24,
            content={"tolerance": 0},
        ),
        q(
            "SHORT_TEXT",
            "Как называется объект БД, ускоряющий поиск по столбцу? (одно слово)",
            points=1,
        ),
    ],
    "Алгоритмы и структуры данных": [
        q(
            "SINGLE_CHOICE",
            "Какова сложность бинарного поиска в отсортированном массиве из n элементов?",
            options=["O(1)", "O(log n)", "O(n)", "O(n log n)"],
            correct=1,
        ),
        q(
            "SINGLE_CHOICE",
            "Какая структура данных работает по принципу LIFO?",
            options=["Очередь", "Стек", "Дек", "Куча"],
            correct=1,
        ),
        q(
            "MULTIPLE_CHOICE",
            "Какие алгоритмы сортировки в худшем случае работают за O(n log n)?",
            options=[
                "Сортировка слиянием",
                "Быстрая сортировка",
                "Пирамидальная сортировка",
                "Сортировка пузырьком",
            ],
            correct=[0, 2],
        ),
        q(
            "TRUE_FALSE",
            "Алгоритм Дейкстры корректно работает с рёбрами отрицательного веса.",
            correct=False,
        ),
        q(
            "NUMERIC",
            "Сколько рёбер в остовном дереве связного графа из 10 вершин?",
            correct=9,
            content={"tolerance": 0},
        ),
        q(
            "ESSAY",
            "Сравните хеш-таблицу и сбалансированное дерево поиска: "
            "когда выбрать каждую структуру? Приведите пример.",
            points=3,
        ),
    ],
    "Қазақ тілі": [
        q(
            "SINGLE_CHOICE",
            "«Кітап» сөзінің көпше түрін таңдаңыз.",
            options=["кітаптар", "кітаплар", "кітаптер", "кітапдар"],
            correct=0,
        ),
        q("TRUE_FALSE", "Қазақ тілінде 42 әріп бар (кириллица негізіндегі әліпби).", correct=True),
        q(
            "MULTIPLE_CHOICE",
            "Төмендегі сөздердің қайсысы зат есім?",
            options=["мектеп", "жүгіру", "қала", "әдемі"],
            correct=[0, 2],
        ),
        q(
            "FILL_IN_THE_BLANK",
            "Қазақстанның астанасы — ___ .",
            correct="Астана",
            content={"case_sensitive": False},
        ),
        q(
            "ESSAY",
            "«Менің мамандығым» тақырыбына 5–7 сөйлемнен тұратын шағын мәтін жазыңыз.",
            points=3,
        ),
    ],
    "Компьютерные сети": [
        q(
            "SINGLE_CHOICE",
            "На каком уровне модели OSI работает маршрутизатор?",
            options=["Канальном", "Сетевом", "Транспортном", "Прикладном"],
            correct=1,
        ),
        q(
            "NUMERIC",
            "Сколько адресов узлов доступно в подсети /24 (без сетевого и широковещательного)?",
            correct=254,
            content={"tolerance": 0},
        ),
        q("TRUE_FALSE", "Протокол UDP гарантирует доставку пакетов.", correct=False),
    ],
}


class Api:
    def __init__(self, base: str, insecure: bool) -> None:
        self.base = base.rstrip("/") + "/api/v1"
        # --insecure только для стенда с самоподписанным сертификатом.
        self.ctx = ssl._create_unverified_context() if insecure else None  # noqa: S323, SLF001
        self.token: str | None = None

    def call(self, method: str, path: str, body=None):
        headers = {"Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest"}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        data = None if body is None else json.dumps(body).encode()
        request = urllib.request.Request(  # noqa: S310 — URL из --base-url
            self.base + path, data=data, headers=headers, method=method
        )  # noqa: S310
        try:
            # URL — из --base-url оператора стенда.
            with urllib.request.urlopen(request, timeout=30, context=self.ctx) as response:  # noqa: S310
                raw = response.read()
                return json.loads(raw) if raw else None
        except urllib.error.HTTPError as error:
            raise SystemExit(
                f"{method} {path} → {error.code}: {error.read()[:400].decode('utf-8', 'replace')}"
            ) from None

    def login(self, org: str, email: str, password: str) -> None:
        result = self.call(
            "POST", "/auth/login", {"organization_slug": org, "email": email, "password": password}
        )
        if result.get("mfa_required"):
            raise SystemExit(
                "Администратору нужна MFA: сид запускается от учётки "
                "без обязательной двухфакторной аутентификации."
            )
        self.token = result["access_token"]


def iso(moment: datetime) -> str:
    return moment.astimezone(UTC).isoformat().replace("+00:00", "Z")


def find_user(api: Api, email: str):
    found = api.call("GET", f"/admin/users?q={urllib.request.quote(email)}&limit=50&offset=0")[
        "items"
    ]
    return next((u for u in found if u["email"].lower() == email.lower()), None)


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--org", default="university")
    parser.add_argument("--admin-email", required=True)
    parser.add_argument("--teacher-email")
    parser.add_argument("--proctor-email")
    parser.add_argument(
        "--also-student",
        action="append",
        default=[],
        help="существующий студент, которого добавить в первую группу",
    )
    parser.add_argument(
        "--with-students",
        action="store_true",
        help="создать демо-группы и студентов (по умолчанию студентов заводит преподаватель)",
    )
    parser.add_argument(
        "--insecure", action="store_true", help="не проверять сертификат (самоподписанный стенд)"
    )
    args = parser.parse_args()
    admin_password = os.environ.get("DEMO_ADMIN_PASSWORD") or sys.exit(
        "DEMO_ADMIN_PASSWORD не задан"
    )
    student_password = os.environ.get("DEMO_STUDENT_PASSWORD")
    if args.with_students and not student_password:
        sys.exit("DEMO_STUDENT_PASSWORD не задан (не короче 12 символов)")

    api = Api(args.base_url, args.insecure)
    api.login(args.org, args.admin_email, admin_password)
    summary: dict = {"groups": {}, "exams": {}}

    group_ids: dict[str, str] = {}
    existing_groups = (
        {g["name"]: g for g in api.call("GET", "/admin/groups?limit=500")["items"]}
        if args.with_students
        else {}
    )
    for group_name, names in GROUPS.items() if args.with_students else []:
        group = existing_groups.get(group_name) or api.call(
            "POST", "/admin/groups", {"name": group_name}
        )
        group_ids[group_name] = group["id"]
        member_ids = []
        for full_name in names:
            email = email_for(full_name)
            user = find_user(api, email) or api.call(
                "POST",
                "/admin/users",
                {
                    "email": email,
                    "full_name": full_name,
                    "password": student_password,
                    "role_codes": ["STUDENT"],
                    "must_change_password": False,
                },
            )
            member_ids.append(user["id"])
        if group_name == "ВТиПО-23-1":
            for email in args.also_student:
                user = find_user(api, email)
                if user:
                    member_ids.append(user["id"])
        result = api.call("POST", f"/admin/groups/{group['id']}/members", {"user_ids": member_ids})
        summary["groups"][group_name] = result["member_count"]

    banks = {b["name"]: b for b in api.call("GET", "/question-banks")}
    question_ids: dict[str, list[str]] = {}
    for bank_name, questions in BANKS.items():
        bank = banks.get(bank_name) or api.call(
            "POST", "/question-banks", {"name": bank_name, "description": "Демо-банк стенда"}
        )
        current = api.call("GET", f"/question-banks/{bank['id']}/questions") or []
        current = current.get("items", current) if isinstance(current, dict) else current
        by_prompt = {item["prompt"]: item["id"] for item in current}
        ids = []
        for spec in questions:
            ids.append(
                by_prompt.get(spec["prompt"])
                or api.call(
                    "POST", "/questions", {"bank_id": bank["id"], "tags": ["демо"], **spec}
                )["id"]
            )
        question_ids[bank_name] = ids

    now = datetime.now(UTC)
    exams = [
        dict(
            title="Базы данных · Рубежный контроль 1",
            bank="Базы данных",
            starts=now - timedelta(minutes=10),
            hours=24 * 7,
            duration=40,
            camera=True,
            mic=True,
            identity=False,
            results="IMMEDIATE",
            publish=True,
            description=(
                "Нормализация, SQL, транзакции. "
                "Результат по автопроверяемым вопросам — сразу после сдачи."
            ),
        ),
        dict(
            title="Алгоритмы и структуры данных · Итоговый экзамен",
            bank="Алгоритмы и структуры данных",
            starts=now - timedelta(minutes=10),
            hours=24 * 7,
            duration=60,
            camera=True,
            mic=True,
            identity=True,
            results="AFTER_GRADING",
            publish=True,
            description="Сложность, структуры данных, графы. Эссе проверяет преподаватель.",
        ),
        dict(
            title="Қазақ тілі · Аралық бақылау",
            bank="Қазақ тілі",
            starts=now + timedelta(days=2),
            hours=24 * 3,
            duration=45,
            camera=True,
            mic=False,
            identity=False,
            results="AFTER_GRADING",
            publish=True,
            description="Грамматика және жазба жұмыс.",
        ),
        dict(
            title="Компьютерные сети · Тест (черновик)",
            bank="Компьютерные сети",
            starts=now + timedelta(days=7),
            hours=48,
            duration=30,
            camera=True,
            mic=True,
            identity=False,
            results="IMMEDIATE",
            publish=False,
            description="Черновик: вопросы ещё дополняются.",
        ),
    ]
    staff = [(args.teacher_email, "TEACHER"), (args.proctor_email, "PROCTOR")]
    existing_exams = {e["title"]: e for e in api.call("GET", "/exams")}
    for spec in exams:
        exam = existing_exams.get(spec["title"])
        if exam is None:
            exam = api.call(
                "POST",
                "/exams",
                {
                    "title": spec["title"],
                    "description": spec["description"],
                    "starts_at": iso(spec["starts"]),
                    "ends_at": iso(spec["starts"] + timedelta(hours=spec["hours"])),
                    "duration_minutes": spec["duration"],
                    "max_attempts": 1,
                    "randomize_questions": False,
                    "randomize_options": True,
                    "question_ids": question_ids[spec["bank"]],
                    "consent_version": "1.0",
                    "requires_camera": spec["camera"],
                    "requires_microphone": spec["mic"],
                    "requires_screen_share": False,
                    "requires_identity_check": spec["identity"],
                    "results_visibility": spec["results"],
                    "allowed_materials": None,
                    "policy_id": None,
                },
            )
            if spec["publish"]:
                api.call("POST", f"/exams/{exam['id']}/publish")
        for email, role in staff:
            user = email and find_user(api, email)
            if user:
                current = api.call("GET", f"/exams/{exam['id']}/staff") or []
                if not any(row["user_id"] == user["id"] and row["role"] == role for row in current):
                    api.call(
                        "POST",
                        f"/exams/{exam['id']}/staff",
                        {"user_ids": [user["id"]], "role": role},
                    )
        if spec["publish"] and group_ids:
            api.call(
                "POST", f"/exams/{exam['id']}/assignments", {"group_ids": list(group_ids.values())}
            )
        summary["exams"][spec["title"]] = "опубликован" if spec["publish"] else "черновик"

    print(json.dumps(summary, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()

"""Журнал аудита в интерфейсе: у каждого действия, которое пишет сервер, есть подпись.

Коды собираются из исходников ``app/*.py`` (AST): аргумент ``action=`` вызовов
``add_audit_log``/``start_session``/``AuditLog`` (обе ветви ``a if cond else b``) и значение
по умолчанию параметра ``action`` у ``start_session``. Каждый код должен иметь перевод
``audit.actions.<код>`` в locales/{ru,kk,en}/admin.json и быть в списке фильтра «Действие»
(apps/web/src/components/admin/auditActions.ts). Типы объектов (``object_type=`` и вид ссылки
на файл ``issue_media_url(kind=...)`` для ``media.accessed``) — так же с ``audit.objects``.
"""

import ast
import json
import re
from pathlib import Path

import pytest

API_APP = Path(__file__).resolve().parents[1] / "app"
WEB_SRC = Path(__file__).resolve().parents[2] / "web" / "src"
FILTER_LIST = WEB_SRC / "components" / "admin" / "auditActions.ts"
LANGS = ("ru", "kk", "en")
AUDIT_CALLS = frozenset({"add_audit_log", "start_session", "AuditLog"})
CODE_PATTERN = re.compile(r"[a-z_]+(?:\.[a-z_]+){1,2}")

pytestmark = pytest.mark.skipif(
    not FILTER_LIST.exists(), reason="исходники веб-клиента недоступны (apps/web)"
)


def call_name(node: ast.Call) -> str | None:
    if isinstance(node.func, ast.Name):
        return node.func.id
    return node.func.attr if isinstance(node.func, ast.Attribute) else None


def string_values(node: ast.AST | None) -> set[str]:
    """Возможные строковые значения выражения: литерал, ветви ``if/else``, операнды ``or``.

    f-строка даёт заведомо неверный код (тест требует литералы); имя переменной — пусто.
    """
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return {node.value}
    if isinstance(node, ast.IfExp):
        return string_values(node.body) | string_values(node.orelse)
    if isinstance(node, ast.BoolOp):
        return set().union(*(string_values(value) for value in node.values))
    if isinstance(node, ast.JoinedStr):
        return {"<f-string>"}
    return set()


def backend_values(keyword: str, calls: frozenset[str]) -> set[str]:
    values: set[str] = set()
    for path in sorted(API_APP.glob("*.py")):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.Call) and call_name(node) in calls:
                for argument in node.keywords:
                    if argument.arg == keyword:
                        values |= string_values(argument.value)
            if isinstance(node, ast.AsyncFunctionDef | ast.FunctionDef) and node.name in calls:
                arguments = node.args
                pairs = list(zip(arguments.kwonlyargs, arguments.kw_defaults, strict=True))
                positional = arguments.posonlyargs + arguments.args
                pairs += list(zip(positional[::-1], arguments.defaults[::-1], strict=False))
                for argument, default in pairs:
                    if argument.arg == keyword and default is not None:
                        values |= string_values(default)
    return values


def admin_locale(lang: str) -> dict:
    return json.loads((WEB_SRC / "locales" / lang / "admin.json").read_text(encoding="utf-8"))


def filter_source() -> str:
    return FILTER_LIST.read_text(encoding="utf-8")


def filter_actions() -> list[str]:
    return re.findall(rf'"({CODE_PATTERN.pattern})"', filter_source())


def filter_object_types() -> set[str]:
    block = filter_source().split("AUDIT_OBJECT_TYPES = [", 1)[1].split("]", 1)[0]
    return set(re.findall(r'"([a-z_]+)"', block))


def test_backend_actions_are_collected() -> None:
    actions = backend_values("action", AUDIT_CALLS)
    # Ветви условных выражений и значение по умолчанию start_session тоже учтены.
    assert {"answer.manually_graded", "answer.grade_overridden", "auth.login_succeeded"} <= actions
    assert {"session.reopened", "session.resumed", "users.imported"} <= actions
    malformed = sorted(code for code in actions if not CODE_PATTERN.fullmatch(code))
    assert malformed == [], (
        f"audit action codes must be literal 'area[.resource].action' strings: {malformed}"
    )


@pytest.mark.parametrize("lang", LANGS)
def test_every_backend_action_has_a_label(lang: str) -> None:
    labels = admin_locale(lang)["audit"]["actions"]
    missing = sorted(
        code
        for code in backend_values("action", AUDIT_CALLS)
        if not str(labels.get(code, "")).strip()
    )
    assert missing == [], f"{lang}/admin.json audit.actions has no label for {missing}"


def test_action_filter_offers_exactly_the_backend_actions() -> None:
    backend = backend_values("action", AUDIT_CALLS)
    listed = filter_actions()
    assert len(listed) == len(set(listed)), "duplicate codes in auditActions.ts"
    assert sorted(backend - set(listed)) == [], "add the new action to auditActions.ts"
    assert sorted(set(listed) - backend) == [], "auditActions.ts lists actions nobody writes"


def test_a_full_action_code_selects_only_itself() -> None:
    """Сервер фильтрует ``action`` по префиксу: полный код не должен быть началом другого."""
    actions = sorted(backend_values("action", AUDIT_CALLS))
    clashes = [
        (left, right)
        for left in actions
        for right in actions
        if right != left and right.startswith(left)
    ]
    assert clashes == []


@pytest.mark.parametrize("lang", LANGS)
def test_families_and_object_types_have_labels(lang: str) -> None:
    audit = admin_locale(lang)["audit"]
    families = set(re.findall(r'key: "([a-z_]+)"', filter_source()))
    assert sorted(key for key in families if not str(audit["families"].get(key, "")).strip()) == []
    object_types = backend_values("object_type", AUDIT_CALLS) | backend_values(
        "kind", frozenset({"issue_media_url"})
    )
    missing = sorted(
        item for item in object_types if not str(audit["objects"].get(item, "")).strip()
    )
    assert missing == [], f"{lang}/admin.json audit.objects has no label for {missing}"
    assert sorted(object_types - filter_object_types()) == []

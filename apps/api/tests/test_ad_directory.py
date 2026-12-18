"""Поиск студентов в Active Directory и добавление их в группу до первого входа."""

import asyncio
from collections.abc import Iterator
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlalchemy.orm import selectinload

from app import ad_auth
from app.config import get_settings
from app.models import AuditLog, User, UserGroup
from tests.conftest import bearer
from tests.test_ad_login import STAFF, STUDENTS, ad_settings, sign_in
from tests.test_teacher_groups import create_group

# --- ad_auth.search_students / find_students -----------------------------------------------


class SearchConnection:
    """ldap3.Connection для поиска: записи каталога, ограничение size_limit."""

    entries: list[tuple[str, dict[str, Any]]] = []
    searches: list[tuple[str, str, int]] = []

    def __init__(self) -> None:
        self.result: dict[str, Any] = {}
        self.response: list[dict[str, Any]] = []

    def bind(self) -> bool:
        return True

    def search(self, base: str, query: str, size_limit: int = 0, **_: Any) -> bool:
        self.searches.append((base, query, size_limit))
        entries = self.entries[:size_limit] if size_limit else self.entries
        truncated = bool(size_limit) and len(self.entries) > size_limit
        self.result = {"description": "sizeLimitExceeded" if truncated else "success"}
        self.response = [
            {"type": "searchResEntry", "dn": dn, "attributes": attributes}
            for dn, attributes in entries
        ]
        return not truncated

    def unbind(self) -> None:
        pass


@pytest.fixture
def ldap(monkeypatch: pytest.MonkeyPatch) -> Iterator[type[SearchConnection]]:
    SearchConnection.entries = []
    SearchConnection.searches = []
    monkeypatch.setattr(ad_auth, "_server", lambda settings: object())
    monkeypatch.setattr(ad_auth, "_connection", lambda *args: SearchConnection())
    yield SearchConnection


def person(login: str, name: str, container: str = STUDENTS) -> tuple[str, dict[str, Any]]:
    return f"CN={login},{container}", {"sAMAccountName": login, "displayName": name}


def test_search_students_uses_anr_in_student_container(ldap: type[SearchConnection]) -> None:
    ldap.entries = [
        person("serikov", "Сериков Ерлан"),
        person("abenova", "Абенова Айгерим"),
        person("teacher", "Преподаватель", STAFF),  # не студент — не показывается
        (f"CN=nologin,{STUDENTS}", {"displayName": "Без логина"}),  # без логина и e-mail
    ]
    found, truncated = ad_auth.search_students("  Абе*)(cn=* ", ad_settings())
    assert [item.login for item in found] == ["abenova", "serikov"]  # по ФИО
    assert {item.kind for item in found} == {"student"} and truncated is False
    base, query, size_limit = ldap.searches[0]
    assert base == STUDENTS and size_limit == ad_auth.MAX_DIRECTORY_RESULTS
    # Ввод экранирован: «*», «(», «)» не превращаются в шаблон или новое условие фильтра.
    assert "(anr=Абе\\2a\\29\\28cn=\\2a)" in query and query.startswith("(&(&(objectClass=user)")

    ldap.entries = [person(f"s{index:02d}", f"Студент {index:02d}") for index in range(30)]
    found, truncated = ad_auth.search_students("Студент", ad_settings())
    assert len(found) == ad_auth.MAX_DIRECTORY_RESULTS and truncated is True

    calls = len(ldap.searches)
    assert ad_auth.search_students(" a ", ad_settings()) == ([], False)
    assert len(ldap.searches) == calls  # короткий запрос в каталог не уходит
    with pytest.raises(ad_auth.DirectoryUnavailable):
        ad_auth.search_students("Абенова", ad_settings(ad_student_dn=""))


def test_find_students_checks_each_login_in_batches(ldap: type[SearchConnection]) -> None:
    ldap.entries = [person("abenova", "Абенова Айгерим"), person("t1", "Учитель", STAFF)]
    logins = ["Abenova", "t1", "missing"] + [f"x{index}" for index in range(97)]
    found = ad_auth.find_students(logins, ad_settings())
    assert list(found) == ["abenova"]  # сотрудник и неизвестные логины не найдены
    assert len(ldap.searches) == 2  # 100 логинов — двумя запросами по 50
    assert all(base == STUDENTS for base, _, _ in ldap.searches)
    assert "(sAMAccountName=abenova)" in ldap.searches[0][1]


# --- /admin/groups/{id}/directory-students ------------------------------------------------


@pytest.fixture
def ad_students(monkeypatch: pytest.MonkeyPatch) -> Iterator[dict[str, ad_auth.AdIdentity]]:
    """AD включён для university-a; каталог студентов подменён."""
    for key, value in {
        "AD_HOST": "dc1.kaztbu.edu.kz",
        "AD_BASE_DN": "OU=University,DC=kaztbu,DC=edu,DC=kz",
        "AD_BIND_DN": "api-kiosk@kaztbu.edu.kz",
        "AD_EMAIL_DOMAIN": "kaztbu.edu.kz",
        "AD_STUDENT_DN": STUDENTS,
        "AD_TEACHER_DN": STAFF,
        "AD_ORGANIZATION_SLUG": "university-a",
    }.items():
        monkeypatch.setenv(key, value)
    get_settings.cache_clear()
    catalog = {
        "abenova": ad_auth.AdIdentity(
            "abenova@kaztbu.edu.kz", "Абенова Айгерим", "abenova", ad_auth.STUDENT
        ),
        "serikov": ad_auth.AdIdentity(
            "serikov@kaztbu.edu.kz", "Сериков Ерлан", "serikov", ad_auth.STUDENT
        ),
        # Уже есть в системе: студент и (по ошибке в каталоге) преподаватель.
        "student-a": ad_auth.AdIdentity(
            "student-a@example.edu", "Student A", "student-a", ad_auth.STUDENT
        ),
        "teacher-a": ad_auth.AdIdentity(
            "teacher-a@example.edu", "Teacher A", "teacher-a", ad_auth.STUDENT
        ),
    }

    def search(query: str, settings: object) -> tuple[list[ad_auth.AdIdentity], bool]:
        if query == "down":
            raise ad_auth.DirectoryUnavailable("unreachable")
        text = query.casefold()
        found = [
            item
            for item in catalog.values()
            if item.login.startswith(text) or item.full_name.casefold().startswith(text)
        ]
        return found, False

    def find(logins: list[str], settings: object) -> dict[str, ad_auth.AdIdentity]:
        return {login: catalog[login] for login in logins if login in catalog}

    monkeypatch.setattr(ad_auth, "search_students", search)
    monkeypatch.setattr(ad_auth, "find_students", find)
    yield catalog
    get_settings.cache_clear()


def url(group_id: str) -> str:
    return f"/api/v1/admin/groups/{group_id}/directory-students"


def test_directory_status_follows_configuration(
    client: TestClient, teacher_tokens: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    status_url = "/api/v1/admin/directory"
    assert client.get(status_url, headers=bearer(teacher_tokens)).json() == {"enabled": False}
    group_id = create_group(client, teacher_tokens, "ИС-11")["id"]
    refused = client.get(url(group_id), params={"q": "абе"}, headers=bearer(teacher_tokens))
    assert refused.status_code == 404
    assert refused.json()["detail"]["code"] == "DIRECTORY_NOT_CONFIGURED"


def test_teacher_finds_and_adds_students_before_first_login(
    client: TestClient,
    ad_students: dict[str, ad_auth.AdIdentity],
    teacher_tokens: dict[str, str],
    admin_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    headers = bearer(teacher_tokens)
    assert client.get("/api/v1/admin/directory", headers=headers).json() == {"enabled": True}
    group_id = create_group(client, teacher_tokens, "ИС-12")["id"]

    found = client.get(url(group_id), params={"q": "Абе"}, headers=headers)
    assert found.status_code == 200, found.text
    assert found.json() == {
        "items": [
            {
                "login": "abenova",
                "full_name": "Абенова Айгерим",
                "email": "abenova@kaztbu.edu.kz",
                "user_id": None,
                "in_group": False,
                "addable": True,
            }
        ],
        "truncated": False,
    }
    existing = client.get(url(group_id), params={"q": "student-a"}, headers=headers).json()
    assert existing["items"][0]["user_id"] == "student-a" and existing["items"][0]["addable"]
    teacher = client.get(url(group_id), params={"q": "teacher-a"}, headers=headers).json()
    assert teacher["items"][0]["addable"] is False  # учётная запись есть, но не студент

    added = client.post(
        url(group_id), json={"logins": ["Abenova", "KAZTBU\\serikov", "student-a"]}, headers=headers
    )
    assert added.status_code == 200, added.text
    assert added.json() == {
        "group_id": group_id,
        "created": 2,
        "added": 3,
        "already_members": 0,
        "member_count": 3,
    }
    again = client.get(url(group_id), params={"q": "Абе"}, headers=headers).json()["items"][0]
    assert again["in_group"] is True and again["user_id"]
    repeated = client.post(url(group_id), json={"logins": ["abenova"]}, headers=headers).json()
    assert (repeated["created"], repeated["added"], repeated["already_members"]) == (0, 0, 1)

    async def load() -> tuple[User, list[str], list[tuple[str, str | None, dict | None]]]:
        async with session_factory() as db:
            user = await db.scalar(
                select(User)
                .where(User.email == "abenova@kaztbu.edu.kz")
                .options(selectinload(User.roles))
            )
            assert user is not None
            groups = list(
                await db.scalars(select(UserGroup.group_id).where(UserGroup.user_id == user.id))
            )
            audit = [
                (row.action, row.actor_id, row.new_values)
                for row in await db.scalars(
                    select(AuditLog).where(AuditLog.object_id == user.id).order_by(AuditLog.id)
                )
            ]
            return user, groups, audit

    user, groups, audit = asyncio.run(load())
    assert [role.code for role in user.roles] == ["STUDENT"] and groups == [group_id]
    assert user.must_change_password is False and user.full_name == "Абенова Айгерим"
    actions = {action: (actor, values) for action, actor, values in audit}
    assert actions["user.created"][0] == "teacher-a"
    assert actions["user.created"][1]["source"] == "active_directory"
    assert ad_auth.LINKED_ACTION in actions

    # Паролем управляет каталог: преподаватель не выдаёт новый пароль, администратор — может.
    reset = f"/api/v1/admin/groups/{group_id}/members/{user.id}/password-reset"
    refused = client.post(reset, headers=headers)
    assert refused.status_code == 403 and refused.json()["detail"]["code"] == "STUDENT_NOT_OWNED"
    assert client.post(reset, headers=bearer(admin_tokens)).status_code == 200


def test_directory_add_refuses_before_creating_anything(
    client: TestClient,
    ad_students: dict[str, ad_auth.AdIdentity],
    teacher_tokens: dict[str, str],
    other_teacher_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    headers = bearer(teacher_tokens)
    group_id = create_group(client, teacher_tokens, "ИС-13")["id"]

    unknown = client.post(url(group_id), json={"logins": ["abenova", "ghost"]}, headers=headers)
    assert unknown.status_code == 422
    assert unknown.json()["detail"]["code"] == "DIRECTORY_STUDENT_NOT_FOUND"
    assert unknown.json()["detail"]["logins"] == ["ghost"]
    not_student = client.post(
        url(group_id), json={"logins": ["serikov", "teacher-a"]}, headers=headers
    )
    assert not_student.status_code == 422
    assert not_student.json()["detail"]["code"] == "USER_NOT_STUDENT"

    async def created() -> int:
        async with session_factory() as db:
            return len(
                list(await db.scalars(select(User.id).where(User.email.like("%@kaztbu.edu.kz"))))
            )

    assert asyncio.run(created()) == 0

    foreign = client.post(
        url(group_id), json={"logins": ["abenova"]}, headers=bearer(other_teacher_tokens)
    )
    assert foreign.status_code == 403
    assert foreign.json()["detail"]["code"] == "GROUP_MANAGE_FORBIDDEN"
    assert (
        client.get(
            url(group_id), params={"q": "Абе"}, headers=bearer(other_teacher_tokens)
        ).status_code
        == 403
    )

    blank = client.post(url(group_id), json={"logins": ["  "]}, headers=headers)
    assert blank.status_code == 422
    down = client.get(url(group_id), params={"q": "down"}, headers=headers)
    assert down.status_code == 503 and down.json()["detail"]["code"] == "DIRECTORY_UNAVAILABLE"


def test_directory_search_is_rate_limited(
    client: TestClient, ad_students: dict[str, ad_auth.AdIdentity], teacher_tokens: dict[str, str]
) -> None:
    from app.directory_api import SEARCH_LIMIT_PER_MINUTE

    headers = bearer(teacher_tokens)
    group_id = create_group(client, teacher_tokens, "ИС-14")["id"]
    codes = [
        client.get(url(group_id), params={"q": "Абе"}, headers=headers).status_code
        for _ in range(SEARCH_LIMIT_PER_MINUTE + 1)
    ]
    assert codes[:-1] == [200] * SEARCH_LIMIT_PER_MINUTE and codes[-1] == 429


def test_teacher_added_student_signs_in_with_ad(
    client: TestClient,
    ad_students: dict[str, ad_auth.AdIdentity],
    teacher_tokens: dict[str, str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    group_id = create_group(client, teacher_tokens, "ИС-15")["id"]
    client.post(url(group_id), json={"logins": ["abenova"]}, headers=bearer(teacher_tokens))

    def authenticate(login: str, password: str, settings: object) -> ad_auth.AdIdentity:
        if password != "ad-pass":
            raise ad_auth.AdAuthError("invalid_credentials")
        return ad_students["abenova"]

    monkeypatch.setattr(ad_auth, "authenticate", authenticate)
    login = sign_in(client, "abenova", "ad-pass")
    assert login.status_code == 200, login.text
    assert login.json()["setup_required"] != "PASSWORD_CHANGE_REQUIRED"
    me = client.get("/api/v1/auth/me", headers=bearer(login.json())).json()
    assert me["email"] == "abenova@kaztbu.edu.kz"


def test_direct_exam_directory(client, teacher_tokens, student_tokens, ad_students):
    from tests.helpers_exams import make_exam

    auth = bearer(teacher_tokens)
    path = "/api/v1/admin/directory-students?q=аб"
    assert client.get(path, headers=bearer(student_tokens)).status_code == 403
    assert client.get(path, headers=auth).json()["items"][0]["login"] == "abenova"
    exam = make_exam(client, teacher_tokens, [], publish=False)
    endpoint = f"/api/v1/exams/{exam['id']}/assignments"

    def submit(login, **kwargs):
        return client.post(
            endpoint, json=dict(directory=dict(logins=[login]), **kwargs), headers=auth
        )

    assert submit("missing").status_code == 422
    assert submit("abenova", group_ids=["no-such-group"]).status_code >= 400
    assert client.get(path, headers=auth).json()["items"][0]["user_id"] is None
    result = submit("abenova")
    assert result.status_code in (200, 201), result.text
    assert len(result.json()) == 1
    assert submit("abenova").json() == []

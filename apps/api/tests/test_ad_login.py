"""Вход через Active Directory университета (app.ad_auth, POST /auth/login)."""

import asyncio
from collections.abc import Iterator
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app import ad_auth
from app.config import Settings, get_settings
from app.models import AuditLog, User
from tests.conftest import PASSWORD, bearer

STUDENTS = "OU=Students,OU=University,DC=kaztbu,DC=edu,DC=kz"
STAFF = "OU=Staff,OU=University,DC=kaztbu,DC=edu,DC=kz"


def ad_settings(**overrides: object) -> Settings:
    values: dict[str, object] = {
        "ad_host": "dc1.kaztbu.edu.kz",
        "ad_base_dn": "OU=University,DC=kaztbu,DC=edu,DC=kz",
        "ad_bind_dn": "api-kiosk@kaztbu.edu.kz",
        "ad_bind_password": "service-secret",
        "ad_email_domain": "kaztbu.edu.kz",
        "ad_student_dn": STUDENTS,
        "ad_teacher_dn": STAFF,
        **overrides,
    }
    return Settings(**values)  # type: ignore[arg-type]


# --- ad_auth: разбор логина, фильтр, роль по OU --------------------------------------------


def test_login_forms_and_filter_escaping() -> None:
    assert ad_auth.normalize_login("  KAZTBU\\Ivanov ") == "Ivanov"
    assert ad_auth.normalize_login("ivanov@kaztbu.edu.kz") == "ivanov@kaztbu.edu.kz"
    query = ad_auth.search_filter("a*)(cn=*", "(objectClass=user)")
    assert query.startswith("(&(objectClass=user)(|(sAMAccountName=")
    assert "a\\2a\\29\\28cn=\\2a" in query and "*)(" not in query
    # Пустой фильтр из окружения — фильтр по умолчанию (только включённые люди).
    assert ad_auth.search_filter("ivanov", "  ").startswith(f"(&{ad_auth.DEFAULT_USER_FILTER}(|")


def test_role_by_container_and_email_fallback() -> None:
    settings = ad_settings()
    assert ad_auth.classify(f"CN=Ivanov I.,OU=IT-21,{STUDENTS}", settings) == ad_auth.STUDENT
    assert ad_auth.classify(f"CN=Petrov P.,OU=Кафедра, {STAFF.lower()}", settings) == "teacher"
    assert ad_auth.classify("CN=api kiosk,OU=Api,OU=University,DC=kaztbu", settings) == "other"
    # Контейнер должен совпадать целиком, а не концом имени OU.
    fake = "CN=x,OU=NotStudents,OU=University,DC=kaztbu,DC=edu,DC=kz"
    assert ad_auth.classify(fake, settings) == "other"
    found = ad_auth.identity(
        f"CN=Ivanov,{STUDENTS}",
        {"samaccountname": "Ivanov", "displayname": "Иванов Иван", "mail": []},
        settings,
    )
    assert (found.email, found.full_name, found.kind) == (
        "ivanov@kaztbu.edu.kz",
        "Иванов Иван",
        "student",
    )
    upn = ad_auth.identity(
        f"CN=P,{STAFF}", {"samaccountname": "p", "userprincipalname": "P@KazTBU.edu.kz"}, settings
    )
    assert upn.email == "p@kaztbu.edu.kz"


class FakeConnection:
    """ldap3.Connection: сервисная учётная запись и пользователь по паролю."""

    directory: dict[str, Any] = {}

    def __init__(self, user: str, password: str) -> None:
        self.user, self.password = user, password
        self.result: dict[str, Any] = {}
        self.response: list[dict[str, Any]] = []

    def bind(self) -> bool:
        expected = self.directory["passwords"].get(self.user)
        if expected == self.password:
            self.result = {"description": "success"}
            return True
        code = self.directory.get("bind_error", "52e")
        self.result = {"description": "invalidCredentials", "message": f"error, data {code}, v"}
        return False

    def search(self, base: str, query: str, **_: Any) -> bool:
        self.searches.append(query)
        self.result = {"description": "success"}
        self.response = [
            {"type": "searchResEntry", "dn": dn, "attributes": attributes}
            for dn, attributes in self.directory["entries"]
        ] + [{"type": "searchResRef", "uri": ["ldaps://other/"]}]
        return True

    def unbind(self) -> None:
        pass

    searches: list[str] = []


@pytest.fixture
def directory(monkeypatch: pytest.MonkeyPatch) -> Iterator[dict[str, Any]]:
    dn = f"CN=Ivanov I.,OU=IT-21,{STUDENTS}"
    state: dict[str, Any] = {
        "passwords": {"api-kiosk@kaztbu.edu.kz": "service-secret", dn: "student-pass"},
        "entries": [(dn, {"sAMAccountName": "ivanov", "displayName": "Иванов Иван"})],
    }
    FakeConnection.directory = state
    FakeConnection.searches = []
    monkeypatch.setattr(ad_auth, "_server", lambda settings: object())
    monkeypatch.setattr(
        ad_auth,
        "_connection",
        lambda server, user, password, settings: FakeConnection(user, password),
    )
    yield state


def test_authenticate_binds_as_found_user(directory: dict[str, Any]) -> None:
    found = ad_auth.authenticate("KAZTBU\\ivanov", "student-pass", ad_settings())
    assert (found.email, found.kind, found.login) == ("ivanov@kaztbu.edu.kz", "student", "ivanov")
    assert "(sAMAccountName=ivanov)" in FakeConnection.searches[0]
    with pytest.raises(ad_auth.AdAuthError) as wrong:
        ad_auth.authenticate("ivanov", "wrong", ad_settings())
    assert wrong.value.reason == "invalid_credentials"
    # Для журнала: какую запись нашёл каталог и что ответил контроллер.
    assert (wrong.value.login, wrong.value.ad_code) == ("ivanov", "52e")
    directory["bind_error"] = "773"
    with pytest.raises(ad_auth.AdAuthError) as expired:
        ad_auth.authenticate("ivanov", "wrong", ad_settings())
    assert expired.value.reason == "password_expired"
    # Пустой пароль AD принял бы как анонимный bind: отказ без обращения к каталогу.
    with pytest.raises(ad_auth.AdAuthError):
        ad_auth.authenticate("ivanov", "", ad_settings())


def test_authenticate_refuses_ambiguous_and_reports_directory_faults(
    directory: dict[str, Any],
) -> None:
    entries = directory["entries"]
    directory["entries"] = []
    with pytest.raises(ad_auth.AdAuthError) as missing:
        ad_auth.authenticate("nobody", "student-pass", ad_settings())
    assert (missing.value.reason, missing.value.login) == ("not_found", None)
    directory["entries"] = entries + [(f"CN=Ivanov 2,{STUDENTS}", {})]
    with pytest.raises(ad_auth.AdAuthError) as ambiguous:
        ad_auth.authenticate("ivanov", "student-pass", ad_settings())
    assert ambiguous.value.reason == "ambiguous"
    directory["passwords"]["api-kiosk@kaztbu.edu.kz"] = "rotated"
    with pytest.raises(ad_auth.DirectoryUnavailable):
        ad_auth.authenticate("ivanov", "student-pass", ad_settings())
    with pytest.raises(ad_auth.DirectoryUnavailable):
        ad_auth.authenticate("ivanov", "x", ad_settings(ad_host=""))


# --- POST /auth/login ------------------------------------------------------------------------


@pytest.fixture
def ad_enabled(monkeypatch: pytest.MonkeyPatch) -> Iterator[list[str]]:
    """AD включён; ad_auth.authenticate подменён: «логин:пароль» → запись каталога."""
    for key, value in {
        "AD_HOST": "dc1.kaztbu.edu.kz",
        "AD_BASE_DN": "OU=University,DC=kaztbu,DC=edu,DC=kz",
        "AD_BIND_DN": "api-kiosk@kaztbu.edu.kz",
        "AD_EMAIL_DOMAIN": "kaztbu.edu.kz",
        "AD_STUDENT_DN": STUDENTS,
        "AD_TEACHER_DN": STAFF,
    }.items():
        monkeypatch.setenv(key, value)
    get_settings.cache_clear()
    calls: list[str] = []
    accounts = {
        ("ivanov", "s-pass"): ad_auth.AdIdentity(
            "ivanov@kaztbu.edu.kz", "Иванов И.", "ivanov", "student"
        ),
        ("petrova", "t-pass"): ad_auth.AdIdentity(
            "petrova@kaztbu.edu.kz", "Петрова А.", "petrova", "teacher"
        ),
        ("kiosk", "k-pass"): ad_auth.AdIdentity("kiosk@kaztbu.edu.kz", "kiosk", "kiosk", "other"),
        ("student-a", "ad-pass"): ad_auth.AdIdentity(
            "student-a@example.edu", "A", "student-a", "student"
        ),
    }

    def fake_authenticate(login: str, password: str, settings: Settings) -> ad_auth.AdIdentity:
        calls.append(login)
        name = ad_auth.normalize_login(login).split("@")[0].lower()
        if name == "down":
            raise ad_auth.DirectoryUnavailable("unreachable")
        if name == "expired":
            raise ad_auth.AdAuthError("password_expired")
        found = accounts.get((name, password))
        if found is None:
            if any(known == name for known, _ in accounts):
                raise ad_auth.AdAuthError("invalid_credentials", login=name, ad_code="52e")
            raise ad_auth.AdAuthError("not_found")
        return found

    monkeypatch.setattr(ad_auth, "authenticate", fake_authenticate)
    yield calls
    get_settings.cache_clear()


def sign_in(client: TestClient, login: str, password: str, organization: str = "university-a"):  # type: ignore[no-untyped-def]
    return client.post(
        "/api/v1/auth/login",
        json={"organization_slug": organization, "email": login, "password": password},
    )


def test_first_ad_login_creates_student_and_teacher(
    client: TestClient,
    ad_enabled: list[str],
    session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("FACE_ENROLLMENT_REQUIRED_ROLES", "STUDENT")
    get_settings.cache_clear()
    student = sign_in(client, "KAZTBU\\Ivanov", "s-pass")
    assert student.status_code == 200, student.text
    # Студенту, как и при локальном входе, сначала нужен эталон лица.
    assert student.json()["setup_required"] == "FACE_ENROLLMENT_REQUIRED"
    me = client.get("/api/v1/auth/me", headers=bearer(student.json())).json()
    assert me["email"] == "ivanov@kaztbu.edu.kz" and me["full_name"] == "Иванов И."
    assert [role["code"] for role in me["roles"]] == ["STUDENT"]

    teacher = sign_in(client, "petrova@kaztbu.edu.kz", "t-pass")
    assert teacher.status_code == 200, teacher.text
    me = client.get("/api/v1/auth/me", headers=bearer(teacher.json())).json()
    assert [role["code"] for role in me["roles"]] == ["TEACHER"]

    # Повторный вход — та же учётная запись, без дубликатов.
    assert sign_in(client, "ivanov", "s-pass").status_code == 200

    async def load() -> tuple[list[User], list[str]]:
        async with session_factory() as db:
            users = list(await db.scalars(select(User).where(User.email.like("%@kaztbu.edu.kz"))))
            actions = list(await db.scalars(select(AuditLog.action)))
            return users, actions

    users, actions = asyncio.run(load())
    assert sorted(user.email for user in users) == [
        "ivanov@kaztbu.edu.kz",
        "petrova@kaztbu.edu.kz",
    ]
    assert actions.count("user.created") == 2


def test_ad_refusals(client: TestClient, ad_enabled: list[str]) -> None:
    wrong = sign_in(client, "ivanov", "bad")
    assert wrong.status_code == 401 and "code" not in str(wrong.json()["detail"])
    expired = sign_in(client, "expired", "whatever")
    assert expired.status_code == 401
    assert expired.json()["detail"]["code"] == "AD_PASSWORD_EXPIRED"
    service = sign_in(client, "kiosk", "k-pass")
    assert service.status_code == 403
    assert service.json()["detail"]["code"] == "AD_ACCOUNT_NOT_ALLOWED"
    down = sign_in(client, "down", "x")
    assert down.status_code == 503
    assert down.json()["detail"]["code"] == "DIRECTORY_UNAVAILABLE"
    assert sign_in(client, " ", "x").status_code == 422


def test_ad_failures_are_explained_in_the_audit_only(
    client: TestClient,
    ad_enabled: list[str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    # Чужой логин и неверный пароль неразличимы в ответе...
    wrong = sign_in(client, "ivanov", "bad")
    unknown = sign_in(client, "nobody-here", "bad")
    assert wrong.status_code == unknown.status_code == 401
    assert wrong.json() == unknown.json()
    sign_in(client, "kiosk", "k-pass")

    async def failures() -> list[AuditLog]:
        async with session_factory() as db:
            query = select(AuditLog).where(AuditLog.action == "auth.login_failed")
            return list(await db.scalars(query.order_by(AuditLog.created_at)))

    # ...а журнал говорит, что ответил каталог (введённый логин сам по себе не пишется).
    rows = asyncio.run(failures())
    assert [row.new_values for row in rows] == [
        {"reason": "AD_INVALID_PASSWORD", "directory_login": "ivanov", "ad_code": "52e"},
        {"reason": "AD_LOGIN_NOT_FOUND"},
        {"reason": "AD_ACCOUNT_NOT_ALLOWED", "directory_login": "kiosk"},
    ]
    # Отказ виден администратору организации, хотя учётной записи в системе нет.
    assert all(row.organization_id is not None for row in rows)


def test_local_accounts_keep_working_and_link_to_ad(
    client: TestClient, ad_enabled: list[str], session_factory: async_sessionmaker[AsyncSession]
) -> None:
    # Локальный пароль подходит — каталог не спрашивается.
    assert sign_in(client, "teacher-a@example.edu", PASSWORD).status_code == 200
    assert ad_enabled == []

    async def flag(must_change: bool) -> None:
        async with session_factory() as db:
            user = await db.get(User, "student-a")
            assert user is not None
            user.must_change_password = must_change
            await db.commit()

    # Студенту выдан временный пароль, но он входит паролем университета: временный пароль
    # отключается, смена локального пароля не требуется.
    asyncio.run(flag(True))
    linked = sign_in(client, "student-a", "ad-pass")
    assert linked.status_code == 200, linked.text
    assert linked.json()["setup_required"] != "PASSWORD_CHANGE_REQUIRED"
    assert sign_in(client, "student-a@example.edu", PASSWORD).status_code == 401


def test_ad_limited_to_its_organization(
    client: TestClient, ad_enabled: list[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("AD_ORGANIZATION_SLUG", "university-b")
    get_settings.cache_clear()
    assert sign_in(client, "ivanov", "s-pass", "university-a").status_code == 401
    assert ad_enabled == []
    assert sign_in(client, "ivanov", "s-pass", "university-b").status_code == 200


def test_concurrent_first_login_reuses_created_account(
    client: TestClient, ad_enabled: list[str], session_factory: async_sessionmaker[AsyncSession]
) -> None:
    """Гонка двух первых входов: вставка упирается в уникальность, берётся уже созданная запись."""
    from starlette.requests import Request

    from app.auth_api import directory_user
    from app.models import Organization

    assert sign_in(client, "ivanov", "s-pass").status_code == 200
    request = Request({"type": "http", "method": "POST", "path": "/", "headers": []})

    async def race() -> tuple[str, str, str]:
        async with session_factory() as db:
            organization = await db.scalar(
                select(Organization).where(Organization.slug == "university-a")
            )
            assert organization is not None
            real_scalar = db.scalar
            missed: list[bool] = []

            async def first_lookup_misses(statement: Any, *args: Any, **kwargs: Any) -> Any:
                if not missed:
                    missed.append(True)
                    return None  # вторая вкладка ещё не видит запись первой
                return await real_scalar(statement, *args, **kwargs)

            db.scalar = first_lookup_misses  # type: ignore[method-assign]
            user = await directory_user(db, request, organization, "ivanov", "s-pass")
            assert user is not None
            # Сессия жива: загруженные объекты читаются без повторной загрузки.
            return user.email, organization.slug, user.id

    email, slug, _ = asyncio.run(race())
    assert (email, slug) == ("ivanov@kaztbu.edu.kz", "university-a")


def test_teacher_cannot_reset_password_after_ad_sign_in(
    client: TestClient,
    ad_enabled: list[str],
    teacher_tokens: dict[str, str],
    admin_tokens: dict[str, str],
) -> None:
    """Студент, созданный преподавателем, вошёл через AD: паролем владеет каталог."""
    from tests.test_teacher_groups import create_group

    group_id = create_group(client, teacher_tokens, "ИС-41")["id"]
    created = client.post(
        f"/api/v1/admin/groups/{group_id}/students",
        headers=bearer(teacher_tokens),
        json={"email": "ivanov@kaztbu.edu.kz", "full_name": "Иванов И."},
    ).json()
    url = f"/api/v1/admin/groups/{group_id}/members/{created['user_id']}/password-reset"
    # До входа через AD преподаватель-создатель выдаёт новый пароль, как раньше.
    assert client.post(url, headers=bearer(teacher_tokens)).status_code == 200

    login = sign_in(client, "ivanov", "s-pass")
    assert login.status_code == 200, login.text
    assert login.json()["setup_required"] != "PASSWORD_CHANGE_REQUIRED"
    refused = client.post(url, headers=bearer(teacher_tokens))
    assert refused.status_code == 403
    assert refused.json()["detail"]["code"] == "STUDENT_NOT_OWNED"
    # Администратор по-прежнему может (например, при отключении AD).
    assert client.post(url, headers=bearer(admin_tokens)).status_code == 200

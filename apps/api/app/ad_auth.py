"""Проверка логина и пароля в Active Directory университета (LDAPS).

Схема (как в соседней системе университета AI Student): bind сервисной учётной записью
(``AD_BIND_DN``) → поиск пользователя под ``AD_BASE_DN`` по фильтру ``AD_USER_FILTER`` (только
включённые учётные записи людей) и логину в любом виде — ``ivanov``, ``KAZTBU\\ivanov``,
``ivanov@kaztbu.edu.kz`` → второй bind под найденным DN с введённым паролем. Пароль нигде не
сохраняется. Роль для новой учётной записи определяется по OU записи: ``AD_STUDENT_DN`` —
студент, ``AD_TEACHER_DN`` — преподаватель.

Поиск студентов для преподавателя (``search_students``, ``find_students``) идёт тем же
служебным bind и только внутри ``AD_STUDENT_DN``: преподаватель добавляет студента в группу
до его первого входа.

Функции синхронные (сетевые): из async-кода — через ``run_in_threadpool``.
"""

import logging
import re
import ssl
from dataclasses import dataclass
from typing import Any

import ldap3
from ldap3.core.exceptions import LDAPException
from ldap3.utils.conv import escape_filter_chars

from app.config import Settings

logger = logging.getLogger(__name__)

# Учётная запись связана с каталогом: создана из AD (первый вход или добавление
# преподавателем из AD) либо впервые подтверждена паролем AD. С этого момента паролем владеет
# каталог, и преподаватель-создатель уже не выдаёт ей новый пароль.
LINKED_ACTION = "user.linked_to_directory"
# Пустой AD_USER_FILTER (compose передаёт пустую строку) не снимает ограничения: только
# включённые учётные записи людей, без компьютеров и отключённых записей.
DEFAULT_USER_FILTER: str = Settings.model_fields["ad_user_filter"].default
# Только нужное для учётной записи (минимум персональных данных).
AD_ATTRIBUTES = ["sAMAccountName", "userPrincipalName", "mail", "displayName", "cn"]
# Подкоды ошибки 49 (invalidCredentials) в сообщении AD: «… AcceptSecurityContext error, data 532».
AD_BIND_ERRORS = {
    "52e": "invalid_credentials",
    "525": "invalid_credentials",
    "530": "account_disabled",
    "531": "account_disabled",
    "533": "account_disabled",
    "701": "account_disabled",
    "532": "password_expired",
    "773": "password_expired",
    "775": "account_locked",
}
MAX_LOGIN_LENGTH = 256
# Поиск студентов преподавателем: не больше записей за запрос, логинов за одно добавление.
MAX_DIRECTORY_RESULTS = 20
MAX_DIRECTORY_LOGINS = 100
_LOGIN_CHUNK = 50

STUDENT = "student"
TEACHER = "teacher"
OTHER = "other"


class AdAuthError(Exception):
    """Вход отклонён каталогом: ``reason`` — invalid_credentials, password_expired,
    account_locked, account_disabled, not_found (логина нет в каталоге), ambiguous (логин
    совпал с несколькими записями).

    Для журнала аудита: ``login`` — sAMAccountName записи, которую каталог нашёл (известен,
    только если запись нашлась), ``ad_code`` — подкод ошибки bind от AD («52e», «773», …).
    Пользователю это не сообщается: ответ одинаков для чужого логина и неверного пароля.
    """

    def __init__(self, reason: str, login: str | None = None, ad_code: str | None = None) -> None:
        super().__init__(reason)
        self.reason = reason
        self.login = login
        self.ad_code = ad_code


class DirectoryUnavailable(Exception):
    """Каталог недоступен или настроен неверно: это не попытка подбора пароля."""


@dataclass(frozen=True)
class AdIdentity:
    email: str
    full_name: str
    login: str
    kind: str  # student | teacher | other


def is_enabled(settings: Settings) -> bool:
    return bool(settings.ad_host.strip() and settings.ad_base_dn and settings.ad_bind_dn)


def applies_to(settings: Settings, organization_slug: str) -> bool:
    configured = settings.ad_organization_slug.strip().lower()
    return is_enabled(settings) and (not configured or configured == organization_slug)


def normalize_login(raw: str) -> str:
    """«KAZTBU\\ivanov» → «ivanov»; логин, UPN или почта — без пробелов по краям."""
    login = raw.strip()
    if "\\" in login:
        login = login.split("\\", 1)[1].strip()
    return login


def students_enabled(settings: Settings) -> bool:
    """Поиск студентов в каталоге: AD настроен и задан контейнер студентов."""
    return is_enabled(settings) and bool(settings.ad_student_dn.strip())


def _base_filter(user_filter: str) -> str:
    base = user_filter.strip() or DEFAULT_USER_FILTER
    return base if base.startswith("(") else f"({base})"


def search_filter(login: str, user_filter: str) -> str:
    value = escape_filter_chars(login)
    alternatives = "".join(
        f"({field}={value})" for field in ("sAMAccountName", "userPrincipalName", "mail")
    )
    return f"(&{_base_filter(user_filter)}(|{alternatives}))"


def name_search_filter(query: str, user_filter: str) -> str:
    """ANR (ambiguous name resolution) AD: начало логина, имени, фамилии или «Имя Фамилия» —
    индексированный поиск без медленных шаблонов ``*текст*``."""
    return f"(&{_base_filter(user_filter)}(anr={escape_filter_chars(query)}))"


def logins_filter(logins: list[str], user_filter: str) -> str:
    alternatives = "".join(f"(sAMAccountName={escape_filter_chars(login)})" for login in logins)
    return f"(&{_base_filter(user_filter)}(|{alternatives}))"


def _first(attributes: dict[str, Any], name: str) -> str:
    value = attributes.get(name.lower())
    if isinstance(value, list):
        value = value[0] if value else ""
    return value.strip() if isinstance(value, str) else ""


def _entries(response: list[dict] | None) -> list[tuple[str, dict[str, Any]]]:
    """Ответ ldap3 → [(dn, атрибуты с именами в нижнем регистре)]; referrals пропускаются."""
    result = []
    for item in response or []:
        if item.get("type") != "searchResEntry" or not item.get("dn"):
            continue
        attributes = {key.lower(): value for key, value in (item.get("attributes") or {}).items()}
        result.append((item["dn"], attributes))
    return result


def _under(dn: str, container: str) -> bool:
    """DN записи лежит внутри контейнера (сравнение без регистра и пробелов после запятых)."""

    def canon(value: str) -> str:
        return re.sub(r"\s*,\s*", ",", value.strip()).casefold()

    target = canon(container)
    return bool(target) and canon(dn).endswith("," + target)


def classify(dn: str, settings: Settings) -> str:
    if _under(dn, settings.ad_student_dn):
        return STUDENT
    if _under(dn, settings.ad_teacher_dn):
        return TEACHER
    return OTHER


def identity(dn: str, attributes: dict[str, Any], settings: Settings) -> AdIdentity:
    login = _first(attributes, "sAMAccountName")
    domain = settings.ad_email_domain.strip().lower()
    email = (
        _first(attributes, "mail")
        or _first(attributes, "userPrincipalName")
        or (f"{login}@{domain}" if login and domain else "")
    ).lower()
    if not email or "@" not in email:
        logger.warning("AD: record without e-mail or userPrincipalName, login rejected")
        raise AdAuthError("invalid_credentials")
    name = _first(attributes, "displayName") or _first(attributes, "cn") or login or email
    return AdIdentity(email=email, full_name=name[:255], login=login, kind=classify(dn, settings))


def bind_failure_code(result: dict | None) -> str | None:
    """Подкод ошибки 49 из сообщения AD («… AcceptSecurityContext error, data 52e, v4563»)."""
    match = re.search(r"data ([0-9a-f]{3})", str((result or {}).get("message", "")), re.I)
    return match.group(1).lower() if match else None


def bind_failure_reason(result: dict | None) -> str:
    return AD_BIND_ERRORS.get(bind_failure_code(result) or "", "invalid_credentials")


def _server(settings: Settings) -> ldap3.Server | ldap3.ServerPool:
    # Только LDAPS с обязательной проверкой сертификата и имени хоста: пароль студента не
    # уходит по сети открытым текстом и не отдаётся подменённому серверу.
    tls = ldap3.Tls(
        validate=ssl.CERT_REQUIRED,
        ca_certs_file=settings.ad_ca_cert_file or None,
    )
    servers = [
        ldap3.Server(
            host,
            port=settings.ad_port,
            use_ssl=True,
            tls=tls,
            get_info=ldap3.NONE,
            connect_timeout=settings.ad_timeout_seconds,
        )
        for host in (item.strip() for item in settings.ad_host.split(","))
        if host
    ]
    if len(servers) == 1:
        return servers[0]
    return ldap3.ServerPool(servers, ldap3.FIRST, active=1, exhaust=False)


def _connection(server: Any, user: str, password: str, settings: Settings) -> ldap3.Connection:
    return ldap3.Connection(
        server,
        user=user,
        password=password,
        authentication=ldap3.SIMPLE,
        read_only=True,
        auto_referrals=False,
        receive_timeout=settings.ad_timeout_seconds,
    )


def _service_search(
    server: Any, settings: Settings, base: str, ldap_filter: str, size_limit: int
) -> tuple[list[tuple[str, dict[str, Any]]], bool]:
    """Поиск под служебной учётной записью: (записи, ответ обрезан по size_limit).

    DirectoryUnavailable — служебный bind отклонён или контейнер поиска не существует."""
    service = _connection(server, settings.ad_bind_dn, settings.ad_bind_password, settings)
    try:
        if not service.bind():
            logger.error(
                "AD: service account bind failed (%s)", (service.result or {}).get("description")
            )
            raise DirectoryUnavailable("service bind failed")
        service.search(
            base,
            ldap_filter,
            attributes=AD_ATTRIBUTES,
            size_limit=size_limit,
            time_limit=settings.ad_timeout_seconds,
        )
        description = (service.result or {}).get("description")
        if description == "noSuchObject":
            logger.error("AD: search base %s does not exist", base)
            raise DirectoryUnavailable("search base not found")
        return _entries(service.response), description == "sizeLimitExceeded"
    finally:
        service.unbind()


def _students(entries: list[tuple[str, dict[str, Any]]], settings: Settings) -> list[AdIdentity]:
    """Записи контейнера студентов с логином и e-mail, без повторов."""
    found: dict[str, AdIdentity] = {}
    for dn, attributes in entries:
        try:
            person = identity(dn, attributes, settings)
        except AdAuthError:
            continue
        if person.kind == STUDENT and person.login:
            found.setdefault(person.login.lower(), person)
    return list(found.values())


def search_students(query: str, settings: Settings) -> tuple[list[AdIdentity], bool]:
    """Студенты из AD_STUDENT_DN по началу логина, имени или фамилии: (до
    MAX_DIRECTORY_RESULTS записей, есть ли ещё). DirectoryUnavailable — сбой каталога."""
    if not students_enabled(settings):
        raise DirectoryUnavailable("AD student search is not configured")
    text = " ".join(query.split())
    if len(text) < 2:
        return [], False
    try:
        entries, truncated = _service_search(
            _server(settings),
            settings,
            settings.ad_student_dn,
            name_search_filter(text, settings.ad_user_filter),
            MAX_DIRECTORY_RESULTS,
        )
    except LDAPException as exc:
        logger.error("AD: %s:%s is unreachable: %s", settings.ad_host, settings.ad_port, exc)
        raise DirectoryUnavailable("directory unreachable") from exc
    students = sorted(_students(entries, settings), key=lambda item: item.full_name.casefold())
    return students[:MAX_DIRECTORY_RESULTS], truncated


def find_students(logins: list[str], settings: Settings) -> dict[str, AdIdentity]:
    """Студенты AD_STUDENT_DN с этими логинами (sAMAccountName): {логин в нижнем регистре:
    запись}. Отсутствующих логинов в ответе нет."""
    if not students_enabled(settings):
        raise DirectoryUnavailable("AD student search is not configured")
    wanted = list(dict.fromkeys(login.lower() for login in logins if login))
    found: dict[str, AdIdentity] = {}
    try:
        server = _server(settings)
        for start in range(0, len(wanted), _LOGIN_CHUNK):
            chunk = wanted[start : start + _LOGIN_CHUNK]
            entries, _ = _service_search(
                server,
                settings,
                settings.ad_student_dn,
                logins_filter(chunk, settings.ad_user_filter),
                len(chunk) * 2,
            )
            for person in _students(entries, settings):
                if person.login.lower() in chunk:
                    found[person.login.lower()] = person
    except LDAPException as exc:
        logger.error("AD: %s:%s is unreachable: %s", settings.ad_host, settings.ad_port, exc)
        raise DirectoryUnavailable("directory unreachable") from exc
    return found


def authenticate(raw_login: str, password: str, settings: Settings) -> AdIdentity:
    """Проверяет логин и пароль в AD; AdAuthError — отказ, DirectoryUnavailable — сбой."""
    if not is_enabled(settings):
        raise DirectoryUnavailable("AD is not configured")
    login = normalize_login(raw_login)
    # Пустой пароль AD принимает как анонимный bind и отвечает успехом — отсекаем заранее.
    if not login or not password or len(login) > MAX_LOGIN_LENGTH:
        raise AdAuthError("invalid_credentials")
    server = _server(settings)
    try:
        entries, _ = _service_search(
            server, settings, settings.ad_base_dn, search_filter(login, settings.ad_user_filter), 5
        )
        unique = {dn.lower(): (dn, attributes) for dn, attributes in entries}
        if not unique:
            raise AdAuthError("not_found")
        if len(unique) > 1:
            logger.warning("AD: login matches %d records, login rejected", len(unique))
            raise AdAuthError("ambiguous")
        dn, attributes = next(iter(unique.values()))
        user = _connection(server, dn, password, settings)
        try:
            if not user.bind():
                raise AdAuthError(
                    bind_failure_reason(user.result),
                    login=_first(attributes, "sAMAccountName") or None,
                    ad_code=bind_failure_code(user.result),
                )
        finally:
            user.unbind()
    except LDAPException as exc:
        logger.error("AD: %s:%s is unreachable: %s", settings.ad_host, settings.ad_port, exc)
        raise DirectoryUnavailable("directory unreachable") from exc
    return identity(dn, attributes, settings)

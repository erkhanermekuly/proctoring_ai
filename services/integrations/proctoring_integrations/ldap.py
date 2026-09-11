"""LDAP / Active Directory через LDAPS (ТЗ §19): поиск пользователей/групп, аутентификация bind."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import Any

from .base import AdapterError, DirectoryProvider, ExternalGroup, ExternalUser

DEFAULT_ATTRS = {
    "external_id": "objectGUID",
    "email": "mail",
    "full_name": "displayName",
    "username": "sAMAccountName",
    "student_id": "employeeNumber",
    "groups": "memberOf",
    "department": "department",
    "group_code": "cn",
    "group_name": "description",
    "group_id": "objectGUID",
}


def _first(value: Any) -> Any:
    if isinstance(value, list | tuple):
        return value[0] if value else None
    return value


def _cn_from_dn(dn: str) -> str:
    for part in str(dn).split(","):
        k, _, v = part.partition("=")
        if k.strip().lower() == "cn":
            return v.strip()
    return str(dn)


class LdapAdapter(DirectoryProvider):
    """config: server_url (ldaps://host:636 | ldap://host с start_tls=true), base_dn, user_search_base, group_search_base,
    user_filter, group_filter, attributes{...}, bind_dn, start_tls, allow_insecure(false), timeout_seconds.
    secrets: bind_password. Соединение создаётся фабрикой (в тестах подменяется mock Connection)."""

    provider = "ldap"

    def __init__(self, config: dict[str, Any] | None = None, secrets: dict[str, Any] | None = None, *, connection_factory: Callable[..., Any] | None = None) -> None:
        super().__init__(config, secrets)
        self.server_url = str(self.config.get("server_url") or "")
        if not self.server_url:
            raise AdapterError("LDAP: не задан server_url")
        self.start_tls = bool(self.config.get("start_tls", False))
        if not self.server_url.lower().startswith("ldaps://") and not self.start_tls and not self.config.get("allow_insecure"):
            raise AdapterError("LDAP: требуется LDAPS (ldaps://) или start_tls=true (ТЗ §19)")
        self.base_dn = str(self.config.get("base_dn") or "")
        self.user_base = str(self.config.get("user_search_base") or self.base_dn)
        self.group_base = str(self.config.get("group_search_base") or self.base_dn)
        self.user_filter = str(self.config.get("user_filter") or "(&(objectClass=person)(mail=*))")
        self.group_filter = str(self.config.get("group_filter") or "(objectClass=group)")
        self.attrs = {**DEFAULT_ATTRS, **(self.config.get("attributes") or {})}
        self.bind_dn = self.config.get("bind_dn")
        self.timeout = float(self.config.get("timeout_seconds", 10))
        self._factory = connection_factory or self._default_factory

    # ------------------------------------------------------------------ соединение
    def _default_factory(self, user: str | None, password: str | None) -> Any:
        import ldap3

        server = ldap3.Server(self.server_url, use_ssl=self.server_url.lower().startswith("ldaps://"), get_info=ldap3.NONE, connect_timeout=self.timeout)
        conn = ldap3.Connection(server, user=user, password=password, auto_bind=False, receive_timeout=self.timeout)
        if self.start_tls and not self.server_url.lower().startswith("ldaps://"):
            conn.start_tls()
        if not conn.bind():
            raise AdapterError("LDAP: bind отклонён")
        return conn

    def _connect(self, user: str | None = None, password: str | None = None) -> Any:
        if user is None:
            user, password = self.bind_dn, self.secret("bind_password")
        try:
            return self._factory(user, password)
        except AdapterError:
            raise
        except Exception as exc:  # noqa: BLE001 — без деталей (могут содержать DN/пароль)
            raise AdapterError(f"LDAP недоступен: {type(exc).__name__}") from exc

    @staticmethod
    def _entries(conn: Any) -> list[dict[str, Any]]:
        out = []
        for e in getattr(conn, "entries", []) or []:
            if isinstance(e, dict):
                out.append(e)
                continue
            attrs = getattr(e, "entry_attributes_as_dict", None)
            if attrs is None:
                attrs = {}
            row = {k: (v if isinstance(v, list) else [v]) for k, v in dict(attrs).items()}
            row["dn"] = getattr(e, "entry_dn", None)
            out.append(row)
        return out

    def _user_from_entry(self, row: dict[str, Any]) -> ExternalUser | None:
        a = self.attrs
        email = _first(row.get(a["email"]))
        ext = _first(row.get(a["external_id"])) or row.get("dn")
        if not email or not ext:
            return None
        groups = row.get(a["groups"]) or []
        return ExternalUser(
            external_id=str(ext).strip("{}"), email=str(email).lower(), full_name=str(_first(row.get(a["full_name"])) or _first(row.get("cn")) or email),
            username=_first(row.get(a["username"])), student_id=(str(_first(row.get(a["student_id"]))) if _first(row.get(a["student_id"])) else None),
            group_codes=[_cn_from_dn(g) for g in (groups if isinstance(groups, list) else [groups]) if g], department=_first(row.get(a["department"])),
            attributes={"dn": row.get("dn")},
        )

    # ------------------------------------------------------------------ операции
    def _search_users_sync(self, query: str | None, limit: int) -> list[ExternalUser]:
        conn = self._connect()
        try:
            flt = self.user_filter if not query else f"(&{self.user_filter}(|({self.attrs['email']}=*{query}*)({self.attrs['full_name']}=*{query}*)({self.attrs['username']}=*{query}*)))"
            attrs = [self.attrs[k] for k in ("external_id", "email", "full_name", "username", "student_id", "groups", "department")]
            conn.search(self.user_base, flt, attributes=attrs, size_limit=limit)
            return [u for u in (self._user_from_entry(r) for r in self._entries(conn)) if u]
        finally:
            with _suppress():
                conn.unbind()

    def _search_groups_sync(self, limit: int) -> list[ExternalGroup]:
        conn = self._connect()
        try:
            a = self.attrs
            conn.search(self.group_base, self.group_filter, attributes=[a["group_code"], a["group_name"], a["group_id"]], size_limit=limit)
            out = []
            for r in self._entries(conn):
                code = _first(r.get(a["group_code"]))
                if not code:
                    continue
                out.append(ExternalGroup(external_id=str(_first(r.get(a["group_id"])) or r.get("dn") or code).strip("{}"), code=str(code), name=str(_first(r.get(a["group_name"])) or code)))
            return out
        finally:
            with _suppress():
                conn.unbind()

    def _authenticate_sync(self, username: str, password: str) -> ExternalUser:
        if not username or not password:
            raise AdapterError("LDAP: пустые учётные данные")
        conn = self._connect()
        try:
            flt = f"(&{self.user_filter}(|({self.attrs['username']}={username})({self.attrs['email']}={username})))"
            attrs = [self.attrs[k] for k in ("external_id", "email", "full_name", "username", "student_id", "groups", "department")]
            conn.search(self.user_base, flt, attributes=attrs, size_limit=2)
            rows = self._entries(conn)
        finally:
            with _suppress():
                conn.unbind()
        if len(rows) != 1 or not rows[0].get("dn"):
            raise AdapterError("LDAP: пользователь не найден")
        user = self._user_from_entry(rows[0])
        if user is None:
            raise AdapterError("LDAP: у пользователя нет email")
        # bind от имени пользователя = проверка пароля
        try:
            user_conn = self._factory(rows[0]["dn"], password)
        except Exception as exc:  # noqa: BLE001
            raise AdapterError("LDAP: неверный логин или пароль") from exc
        with _suppress():
            user_conn.unbind()
        return user

    async def search_users(self, query: str | None = None, *, limit: int = 1000) -> list[ExternalUser]:
        return await asyncio.to_thread(self._search_users_sync, query, limit)

    async def search_groups(self, *, limit: int = 1000) -> list[ExternalGroup]:
        return await asyncio.to_thread(self._search_groups_sync, limit)

    async def authenticate(self, username: str, password: str) -> ExternalUser:
        return await asyncio.to_thread(self._authenticate_sync, username, password)

    async def test_connection(self) -> dict[str, Any]:
        def _probe() -> None:
            conn = self._connect()
            with _suppress():
                conn.unbind()

        await asyncio.to_thread(_probe)
        return {"ok": True, "provider": self.provider, "tls": self.server_url.lower().startswith("ldaps://") or self.start_tls}


class _suppress:
    def __enter__(self) -> None:
        return None

    def __exit__(self, *exc: Any) -> bool:
        return True

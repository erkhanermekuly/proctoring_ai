"""Platonus SIS adapter (ТЗ §19): студенты, группы, дисциплины, экзамены, результаты.

Publicly документированного API Platonus нет — адаптер реализует generic REST с настраиваемыми endpoint'ами,
пагинацией и маппингом полей (config["endpoints"], config["mapping"]). Для dev/тестов — MockPlatonusAdapter.
"""

from __future__ import annotations

from typing import Any

import httpx

from .base import AdapterError, ExternalCourse, ExternalExam, ExternalGroup, ExternalUser, ResultPush, SisProvider

DEFAULT_ENDPOINTS = {
    "ping": "/api/ping",
    "students": "/api/students",
    "groups": "/api/groups",
    "disciplines": "/api/disciplines",
    "exams": "/api/exams",
    "results": "/api/results",
}

DEFAULT_MAPPING: dict[str, dict[str, str]] = {
    "student": {"external_id": "id", "email": "email", "full_name": "fullName", "student_id": "studentId", "group_code": "groupCode", "username": "login"},
    "group": {"external_id": "id", "code": "code", "name": "name", "department": "department"},
    "discipline": {"external_id": "id", "code": "code", "title": "title", "description": "description", "teacher_external_id": "teacherId"},
    "exam": {"external_id": "id", "title": "title", "course_external_id": "disciplineId", "starts_at": "startsAt", "ends_at": "endsAt", "duration_minutes": "durationMinutes"},
}


def _pick(row: dict[str, Any], mapping: dict[str, str], key: str, default: Any = None) -> Any:
    field = mapping.get(key, key)
    return row.get(field, row.get(key, default))


class PlatonusAdapter(SisProvider):
    provider = "platonus"

    def __init__(self, config: dict[str, Any] | None = None, secrets: dict[str, Any] | None = None, *, transport: httpx.AsyncBaseTransport | None = None) -> None:
        super().__init__(config, secrets)
        self.base_url = str(self.config.get("base_url") or "").rstrip("/")
        if not self.base_url:
            raise AdapterError("Platonus: не задан base_url")
        self.endpoints = {**DEFAULT_ENDPOINTS, **(self.config.get("endpoints") or {})}
        self.mapping = {k: {**DEFAULT_MAPPING[k], **(self.config.get("mapping", {}).get(k) or {})} for k in DEFAULT_MAPPING}
        self.page_size = int(self.config.get("page_size", 200))
        self.timeout = float(self.config.get("timeout_seconds", 20))
        self._transport = transport
        self._client: httpx.AsyncClient | None = None

    def _headers(self) -> dict[str, str]:
        headers = {"Accept": "application/json"}
        token = self.secret("token") or self.secret("api_key")
        if token:
            headers["Authorization"] = f"Bearer {token}"
        return headers

    def client(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = httpx.AsyncClient(base_url=self.base_url, headers=self._headers(), timeout=self.timeout, transport=self._transport)
        return self._client

    async def close(self) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None

    async def _get(self, path: str, params: dict[str, Any] | None = None) -> Any:
        try:
            res = await self.client().get(path, params=params)
        except httpx.HTTPError as exc:
            raise AdapterError(f"Platonus недоступен: {type(exc).__name__}") from exc
        if res.status_code >= 400:
            raise AdapterError(f"Platonus ответил {res.status_code} на {path}")
        try:
            return res.json()
        except ValueError as exc:
            raise AdapterError("Platonus вернул не-JSON ответ") from exc

    async def _paged(self, path: str, params: dict[str, Any] | None = None) -> list[dict[str, Any]]:
        """Пагинация page/pageSize; ответ — список либо {items|data|results:[...], total?|hasMore?|next?}."""
        out: list[dict[str, Any]] = []
        page = 1
        while True:
            data = await self._get(path, {**(params or {}), "page": page, "pageSize": self.page_size})
            if isinstance(data, list):
                out.extend(data)
                if len(data) < self.page_size:
                    break
            elif isinstance(data, dict):
                items = data.get("items") or data.get("data") or data.get("results") or []
                out.extend(items)
                total = data.get("total")
                has_more = data.get("hasMore", data.get("has_more"))
                if has_more is False or not items or (total is not None and len(out) >= int(total)) or (has_more is None and total is None and len(items) < self.page_size):
                    break
            else:
                break
            page += 1
            if page > 10000:
                raise AdapterError("Platonus: превышен лимит страниц")
        return out

    async def test_connection(self) -> dict[str, Any]:
        await self._get(self.endpoints["ping"])
        return {"ok": True, "provider": self.provider}

    async def fetch_students(self, *, group_code: str | None = None) -> list[ExternalUser]:
        m = self.mapping["student"]
        rows = await self._paged(self.endpoints["students"], {"group": group_code} if group_code else None)
        out = []
        for r in rows:
            ext_id = _pick(r, m, "external_id")
            email = _pick(r, m, "email")
            if not ext_id or not email:
                continue
            groups = _pick(r, m, "group_code")
            out.append(ExternalUser(
                external_id=str(ext_id), email=str(email).lower(), full_name=str(_pick(r, m, "full_name") or email),
                username=_pick(r, m, "username"), student_id=(str(_pick(r, m, "student_id")) if _pick(r, m, "student_id") else None),
                group_codes=[str(g) for g in (groups if isinstance(groups, list) else [groups]) if g], roles=["student"],
            ))
        return out

    async def fetch_groups(self) -> list[ExternalGroup]:
        m = self.mapping["group"]
        rows = await self._paged(self.endpoints["groups"])
        return [ExternalGroup(external_id=str(_pick(r, m, "external_id")), code=str(_pick(r, m, "code")), name=str(_pick(r, m, "name") or _pick(r, m, "code")), department=_pick(r, m, "department")) for r in rows if _pick(r, m, "external_id") and _pick(r, m, "code")]

    async def fetch_disciplines(self) -> list[ExternalCourse]:
        m = self.mapping["discipline"]
        rows = await self._paged(self.endpoints["disciplines"])
        return [ExternalCourse(external_id=str(_pick(r, m, "external_id")), code=str(_pick(r, m, "code")), title=str(_pick(r, m, "title") or _pick(r, m, "code")), description=_pick(r, m, "description"), teacher_external_id=_pick(r, m, "teacher_external_id")) for r in rows if _pick(r, m, "external_id") and _pick(r, m, "code")]

    async def fetch_exams(self, *, course_external_id: str | None = None) -> list[ExternalExam]:
        m = self.mapping["exam"]
        rows = await self._paged(self.endpoints["exams"], {"discipline": course_external_id} if course_external_id else None)
        out = []
        for r in rows:
            if not _pick(r, m, "external_id"):
                continue
            dur = _pick(r, m, "duration_minutes")
            out.append(ExternalExam(external_id=str(_pick(r, m, "external_id")), title=str(_pick(r, m, "title") or "Exam"), course_external_id=(str(_pick(r, m, "course_external_id")) if _pick(r, m, "course_external_id") else None), starts_at=_pick(r, m, "starts_at"), ends_at=_pick(r, m, "ends_at"), duration_minutes=int(dur) if dur else None, description=r.get("description")))
        return out

    async def push_results(self, results: list[ResultPush]) -> dict[str, Any]:
        payload = {"results": [r.to_dict() for r in results]}
        try:
            res = await self.client().post(self.endpoints["results"], json=payload)
        except httpx.HTTPError as exc:
            raise AdapterError(f"Platonus недоступен: {type(exc).__name__}") from exc
        if res.status_code >= 400:
            raise AdapterError(f"Platonus отклонил результаты: {res.status_code}")
        body: dict[str, Any] = {}
        try:
            body = res.json() if res.content else {}
        except ValueError:
            body = {}
        return {"pushed": len(results), "accepted": int(body.get("accepted", len(results))), "rejected": body.get("rejected", [])}


class MockPlatonusAdapter(SisProvider):
    """Детерминированные данные для dev/тестов (без сети)."""

    provider = "platonus"

    def __init__(self, config: dict[str, Any] | None = None, secrets: dict[str, Any] | None = None) -> None:
        super().__init__(config, secrets)
        n = int(self.config.get("mock_students", 4))
        self.groups = [ExternalGroup(external_id="g-1", code="IS-21", name="ИС-21", department="Информационные системы"), ExternalGroup(external_id="g-2", code="CS-22", name="CS-22", department="Computer Science")]
        self.students = [ExternalUser(external_id=f"p-{i:03d}", email=f"platonus{i}@example.edu", full_name=f"Студент Platonus {i}", student_id=f"P2026{i:03d}", group_codes=[self.groups[i % 2].code], roles=["student"], username=f"platonus{i}") for i in range(1, n + 1)]
        self.disciplines = [ExternalCourse(external_id="d-101", code="CS301", title="Архитектура информационных систем"), ExternalCourse(external_id="d-102", code="CS310", title="Базы данных")]
        self.exams = [ExternalExam(external_id="e-1001", title="Platonus: Итоговый по CS301", course_external_id="d-101", starts_at="2026-09-10T08:00:00Z", ends_at="2026-09-30T18:00:00Z", duration_minutes=60), ExternalExam(external_id="e-1002", title="Platonus: Рубежный по CS310", course_external_id="d-102", duration_minutes=45)]
        self.pushed: list[ResultPush] = []

    async def fetch_students(self, *, group_code: str | None = None) -> list[ExternalUser]:
        return [s for s in self.students if not group_code or group_code in s.group_codes]

    async def fetch_groups(self) -> list[ExternalGroup]:
        return list(self.groups)

    async def fetch_disciplines(self) -> list[ExternalCourse]:
        return list(self.disciplines)

    async def fetch_exams(self, *, course_external_id: str | None = None) -> list[ExternalExam]:
        return [e for e in self.exams if not course_external_id or e.course_external_id == course_external_id]

    async def push_results(self, results: list[ResultPush]) -> dict[str, Any]:
        self.pushed.extend(results)
        return {"pushed": len(results), "accepted": len(results), "rejected": []}

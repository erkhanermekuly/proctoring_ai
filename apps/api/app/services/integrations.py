"""Интеграции через adapter layer (ТЗ §19, ADR-008): подключения, Platonus/LDAP sync, LDAP login, SSO (OIDC/SAML), LTI 1.3.

Секреты никогда не хранятся в config и не возвращаются клиенту — только ссылка secret_ref (env:/file:).
run_platonus_sync/run_ldap_sync используются и worker'ом (Celery, очередь sync), и inline при отсутствии брокера.
"""

from __future__ import annotations

import secrets
from datetime import timedelta
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from ..api.deps import CurrentUser
from ..core.audit import write_audit
from ..core.config import settings
from ..core.errors import AppError, Conflict, Forbidden, NotFound, Unauthorized, ValidationFailed
from ..core.idempotency import get_cached, store
from ..core.logging import get_logger
from ..core.rbac import RoleCode
from ..core.states import SessionStatus
from ..core.tasks import send_task
from ..core.time import iso, utcnow
from ..models.admin import IntegrationConnection, SyncJob
from ..models.auth import Department, Group, GroupMember, Organization, Role, User, UserRole
from ..models.exam import Course, Exam, ExamSession
from ..schemas.integrations import ConnectionCreate, ConnectionUpdate, LdapLoginIn, PlatonusSyncIn

log = get_logger(__name__)

SSO_STATE_TTL_S = 600
SSO_PROVIDERS = ("oidc", "saml")
LTI_PROVIDERS = ("moodle_lti", "lti")
SYNC_TASKS = {"platonus": "worker.tasks.sync.run_platonus_sync", "ldap": "worker.tasks.sync.run_ldap_sync"}
ALLOWED_EXTERNAL_ROLES = {RoleCode.STUDENT.value, RoleCode.TEACHER.value, RoleCode.PROCTOR.value, RoleCode.COMMITTEE.value}


class AdapterFailed(AppError):
    status_code = 502
    code = "integration_error"


class AdapterNotAvailable(AppError):
    status_code = 501
    code = "adapter_unavailable"


def _adapter(conn: IntegrationConnection):  # noqa: ANN202
    from proctoring_integrations import AdapterError, AdapterUnavailable, get_adapter

    try:
        return get_adapter(conn.provider, conn.config, secret_ref=conn.secret_ref)
    except AdapterUnavailable as exc:
        raise AdapterNotAvailable(str(exc)) from exc
    except AdapterError as exc:
        raise ValidationFailed(f"Конфигурация интеграции некорректна: {exc}") from exc


def connection_out(c: IntegrationConnection) -> dict[str, Any]:
    return {"id": c.id, "organization_id": c.organization_id, "provider": c.provider, "name": c.name, "config": c.config, "secret_ref": c.secret_ref, "has_secret": bool(c.secret_ref), "is_enabled": c.is_enabled, "status": c.status, "status_message": c.status_message, "last_sync_at": c.last_sync_at, "schedule_cron": c.schedule_cron, "created_by": c.created_by, "created_at": c.created_at, "updated_at": c.updated_at}


# ------------------------------------------------------------------ connections
async def list_connections(db: AsyncSession, user: CurrentUser, *, provider: str | None = None) -> list[IntegrationConnection]:
    stmt = select(IntegrationConnection).where(IntegrationConnection.organization_id == user.organization_id)
    if provider:
        stmt = stmt.where(IntegrationConnection.provider == provider)
    return list((await db.execute(stmt.order_by(IntegrationConnection.provider, IntegrationConnection.name))).scalars().all())


async def get_connection(db: AsyncSession, organization_id: str, connection_id: str) -> IntegrationConnection:
    row = (await db.execute(select(IntegrationConnection).where(IntegrationConnection.id == connection_id, IntegrationConnection.organization_id == organization_id))).scalar_one_or_none()
    if row is None:
        raise NotFound("Подключение не найдено")
    return row


async def _pick_connection(db: AsyncSession, organization_id: str, providers: tuple[str, ...], connection_id: str | None) -> IntegrationConnection:
    if connection_id:
        conn = await get_connection(db, organization_id, connection_id)
        if conn.provider not in providers:
            raise ValidationFailed(f"Подключение имеет провайдер {conn.provider}, ожидается {'/'.join(providers)}")
        if not conn.is_enabled:
            raise ValidationFailed("Подключение отключено")
        return conn
    conn = (await db.execute(select(IntegrationConnection).where(IntegrationConnection.organization_id == organization_id, IntegrationConnection.provider.in_(providers), IntegrationConnection.is_enabled.is_(True)).order_by(IntegrationConnection.created_at))).scalars().first()
    if conn is None:
        raise NotFound(f"Нет активного подключения {'/'.join(providers)}")
    return conn


async def create_connection(db: AsyncSession, user: CurrentUser, data: ConnectionCreate) -> IntegrationConnection:
    dup = (await db.execute(select(IntegrationConnection.id).where(IntegrationConnection.organization_id == user.organization_id, IntegrationConnection.provider == data.provider, IntegrationConnection.name == data.name))).scalar_one_or_none()
    if dup:
        raise Conflict("Подключение с таким именем уже существует")
    row = IntegrationConnection(organization_id=user.organization_id, provider=data.provider, name=data.name, config=data.config, secret_ref=data.secret_ref, is_enabled=data.is_enabled, schedule_cron=data.schedule_cron, status="unknown", created_by=user.id)
    db.add(row)
    await db.flush()
    await write_audit(db, action="integration.create", object_type="integration_connection", object_id=row.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, new_values={"provider": row.provider, "name": row.name, "config": row.config, "has_secret": bool(row.secret_ref), "is_enabled": row.is_enabled}, ip=user.ip, user_agent=user.user_agent)
    return row


async def update_connection(db: AsyncSession, user: CurrentUser, connection_id: str, data: ConnectionUpdate) -> IntegrationConnection:
    row = await get_connection(db, user.organization_id, connection_id)
    changes = data.model_dump(exclude_unset=True)
    old = {k: (bool(getattr(row, k)) if k == "secret_ref" else getattr(row, k)) for k in changes}
    for k, v in changes.items():
        setattr(row, k, v)
    if changes:
        row.status, row.status_message = "unknown", None
    db.add(row)
    await write_audit(db, action="integration.update", object_type="integration_connection", object_id=row.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values=old, new_values={k: (bool(v) if k == "secret_ref" else v) for k, v in changes.items()}, ip=user.ip, user_agent=user.user_agent)
    return row


async def delete_connection(db: AsyncSession, user: CurrentUser, connection_id: str) -> None:
    row = await get_connection(db, user.organization_id, connection_id)
    await db.delete(row)
    await write_audit(db, action="integration.delete", object_type="integration_connection", object_id=connection_id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values={"provider": row.provider, "name": row.name}, ip=user.ip, user_agent=user.user_agent)


async def test_connection(db: AsyncSession, user: CurrentUser, connection_id: str) -> dict[str, Any]:
    row = await get_connection(db, user.organization_id, connection_id)
    adapter = _adapter(row)
    ok, message, details = False, None, None
    try:
        res = await adapter.test_connection()
        ok = bool(res.get("ok", True))
        details = {k: v for k, v in res.items() if k not in ("ok",)}
        message = None if ok else "Проверка не пройдена"
    except Exception as exc:  # noqa: BLE001 — текст без секретов
        message = f"{type(exc).__name__}: {exc}"[:500]
    finally:
        try:
            await adapter.close()
        except Exception:  # noqa: BLE001
            pass
    row.status, row.status_message = ("ok" if ok else "error"), message
    db.add(row)
    await write_audit(db, action="integration.test", object_type="integration_connection", object_id=row.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, details={"ok": ok, "message": message}, ip=user.ip, user_agent=user.user_agent)
    return {"ok": ok, "provider": row.provider, "status": row.status, "message": message, "details": details}


# ------------------------------------------------------------------ sync jobs
async def _enqueue(db: AsyncSession, job: SyncJob, provider: str) -> SyncJob:
    task_id = send_task(SYNC_TASKS[provider], args=[job.id], queue="sync")
    if task_id:
        job.celery_task_id = task_id
        db.add(job)
        await db.flush()
        return job
    runner = run_platonus_sync if provider == "platonus" else run_ldap_sync
    return await runner(db, job.id)


async def start_platonus_sync(db: AsyncSession, user: CurrentUser, data: PlatonusSyncIn, *, idempotency_key: str | None) -> tuple[SyncJob, bool]:
    if idempotency_key:
        existing = (await db.execute(select(SyncJob).where(SyncJob.idempotency_key == idempotency_key, SyncJob.organization_id == user.organization_id))).scalar_one_or_none()
        if existing is not None:
            return existing, True
    conn = await _pick_connection(db, user.organization_id, ("platonus",), data.connection_id)
    if data.scope == "results" and not data.exam_id:
        raise ValidationFailed("Для scope=results требуется exam_id")
    if data.exam_id:
        exam = (await db.execute(select(Exam).where(Exam.id == data.exam_id, Exam.organization_id == user.organization_id))).scalar_one_or_none()
        if exam is None:
            raise NotFound("Экзамен не найден")
    job = SyncJob(organization_id=user.organization_id, connection_id=conn.id, job_type=f"platonus.{data.scope}", status="queued", idempotency_key=idempotency_key, requested_by=user.id, stats={"params": {"exam_id": data.exam_id, "group_code": data.group_code}})
    db.add(job)
    await db.flush()
    await write_audit(db, action="integration.sync_request", object_type="sync_job", object_id=job.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, new_values={"job_type": job.job_type, "connection_id": conn.id, "exam_id": data.exam_id}, ip=user.ip, user_agent=user.user_agent)
    return await _enqueue(db, job, "platonus"), False


async def start_ldap_sync(db: AsyncSession, user: CurrentUser, *, connection_id: str | None, query: str | None, idempotency_key: str | None) -> tuple[SyncJob, bool]:
    if idempotency_key:
        existing = (await db.execute(select(SyncJob).where(SyncJob.idempotency_key == idempotency_key, SyncJob.organization_id == user.organization_id))).scalar_one_or_none()
        if existing is not None:
            return existing, True
    conn = await _pick_connection(db, user.organization_id, ("ldap",), connection_id)
    job = SyncJob(organization_id=user.organization_id, connection_id=conn.id, job_type="ldap.users", status="queued", idempotency_key=idempotency_key, requested_by=user.id, stats={"params": {"query": query}})
    db.add(job)
    await db.flush()
    await write_audit(db, action="integration.sync_request", object_type="sync_job", object_id=job.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, new_values={"job_type": job.job_type, "connection_id": conn.id}, ip=user.ip, user_agent=user.user_agent)
    return await _enqueue(db, job, "ldap"), False


async def list_jobs(db: AsyncSession, user: CurrentUser, *, connection_id: str | None = None, status: str | None = None, page: int = 1, page_size: int = 50) -> tuple[list[SyncJob], int]:
    stmt = select(SyncJob).where(SyncJob.organization_id == user.organization_id)
    if connection_id:
        stmt = stmt.where(SyncJob.connection_id == connection_id)
    if status:
        stmt = stmt.where(SyncJob.status == status)
    total = int((await db.execute(select(func.count()).select_from(stmt.subquery()))).scalar_one())
    rows = (await db.execute(stmt.order_by(SyncJob.created_at.desc()).offset((page - 1) * page_size).limit(page_size))).scalars().all()
    return list(rows), total


async def get_job(db: AsyncSession, user: CurrentUser, job_id: str) -> SyncJob:
    row = (await db.execute(select(SyncJob).where(SyncJob.id == job_id, SyncJob.organization_id == user.organization_id))).scalar_one_or_none()
    if row is None:
        raise NotFound("Задача синхронизации не найдена")
    return row


# ------------------------------------------------------------------ upsert helpers (external users/groups)
async def _roles_map(db: AsyncSession) -> dict[str, Role]:
    return {r.code: r for r in (await db.execute(select(Role))).scalars().all()}


async def _ensure_group(db: AsyncSession, organization_id: str, code: str, *, name: str | None = None, external_id: str | None = None, source: str, department_id: str | None = None, cache: dict[str, Group]) -> Group:
    g = cache.get(code) or (await db.execute(select(Group).where(Group.organization_id == organization_id, Group.code == code))).scalar_one_or_none()
    if g is None:
        g = Group(organization_id=organization_id, code=code, name=name or code, external_id=external_id, source=source, department_id=department_id)
        db.add(g)
        await db.flush()
    else:
        if name and g.name != name:
            g.name = name
        if external_id and not g.external_id:
            g.external_id = external_id
        if department_id and not g.department_id:
            g.department_id = department_id
        db.add(g)
    cache[code] = g
    return g


async def _ensure_department(db: AsyncSession, organization_id: str, name: str | None, cache: dict[str, Department]) -> str | None:
    if not name:
        return None
    d = cache.get(name) or (await db.execute(select(Department).where(Department.organization_id == organization_id, Department.name == name))).scalar_one_or_none()
    if d is None:
        d = Department(organization_id=organization_id, name=name)
        db.add(d)
        await db.flush()
    cache[name] = d
    return d.id


async def upsert_external_user(db: AsyncSession, organization_id: str, ext: Any, *, provider: str, roles_map: dict[str, Role], default_role: str = RoleCode.STUDENT.value, group_cache: dict[str, Group] | None = None, dep_cache: dict[str, Department] | None = None, granted_by: str | None = None) -> tuple[User, str]:
    """Создаёт/обновляет пользователя по external_id либо email. Возвращает (user, created|updated|skipped)."""
    email = str(ext.email).lower()
    stmt = select(User).options(selectinload(User.roles).selectinload(UserRole.role)).where(User.organization_id == organization_id)
    row = (await db.execute(stmt.where(User.auth_provider == provider, User.external_id == str(ext.external_id)))).scalar_one_or_none()
    if row is None:
        row = (await db.execute(stmt.where(User.email == email))).scalar_one_or_none()
    group_cache = group_cache if group_cache is not None else {}
    dep_cache = dep_cache if dep_cache is not None else {}
    dep_id = await _ensure_department(db, organization_id, getattr(ext, "department", None), dep_cache)
    wanted_roles = [r for r in (ext.roles or []) if r in ALLOWED_EXTERNAL_ROLES] or [default_role]
    status = "skipped"
    if row is None:
        row = User(organization_id=organization_id, email=email, username=ext.username or email.split("@")[0], full_name=ext.full_name or email, auth_provider=provider, external_id=str(ext.external_id), student_id=ext.student_id, locale=(ext.locale if ext.locale in ("ru", "kk", "en") else "ru"), department_id=dep_id, attributes={"synced_at": iso(utcnow()), "source": provider, **{k: v for k, v in (ext.attributes or {}).items() if isinstance(v, str | int | float | bool)}})
        db.add(row)
        await db.flush()
        for code in wanted_roles:
            db.add(UserRole(user_id=row.id, role_id=roles_map[code].id, granted_by=granted_by))
        status = "created"
    else:
        changed = False
        for field, value in (("full_name", ext.full_name), ("student_id", ext.student_id), ("username", ext.username), ("department_id", dep_id), ("external_id", str(ext.external_id))):
            if value and getattr(row, field) != value:
                setattr(row, field, value)
                changed = True
        if row.auth_provider == "local" and provider != "local" and row.password_hash is None:
            row.auth_provider, changed = provider, True
        existing_roles = row.role_codes
        for code in wanted_roles:
            if code not in existing_roles:
                db.add(UserRole(user_id=row.id, role_id=roles_map[code].id, granted_by=granted_by))
                changed = True
        row.attributes = {**(row.attributes or {}), "synced_at": iso(utcnow()), "source": provider}
        db.add(row)
        status = "updated" if changed else "skipped"
    for code in ext.group_codes or []:
        g = await _ensure_group(db, organization_id, code, source=provider, cache=group_cache)
        if (await db.execute(select(GroupMember.id).where(GroupMember.group_id == g.id, GroupMember.user_id == row.id))).scalar_one_or_none() is None:
            db.add(GroupMember(group_id=g.id, user_id=row.id))
    await db.flush()
    return row, status


# ------------------------------------------------------------------ sync runners (worker + inline)
async def _load_job(db: AsyncSession, job_id: str) -> SyncJob:
    job = (await db.execute(select(SyncJob).options(selectinload(SyncJob.connection)).where(SyncJob.id == job_id))).scalar_one_or_none()
    if job is None:
        raise NotFound("Задача синхронизации не найдена")
    return job


async def _finish(db: AsyncSession, job: SyncJob, *, stats: dict[str, Any] | None, error: str | None) -> SyncJob:
    job.finished_at = utcnow()
    job.status = "failed" if error else "done"
    job.error = error
    job.stats = {**(job.stats or {}), **(stats or {})}
    conn = job.connection
    conn.last_sync_at = job.finished_at
    conn.status, conn.status_message = ("error" if error else "ok"), error
    db.add_all([job, conn])
    await db.flush()
    await write_audit(db, action="integration.sync", object_type="sync_job", object_id=job.id, actor_id=job.requested_by, actor_role=None, organization_id=job.organization_id, new_values={"job_type": job.job_type, "status": job.status, "stats": {k: v for k, v in job.stats.items() if k != "params"}}, details={"error": error})
    return job


async def _sync_groups(db: AsyncSession, org_id: str, adapter: Any, caches: dict[str, dict]) -> dict[str, int]:
    out = {"groups_created": 0, "groups_updated": 0}
    for g in await adapter.fetch_groups():
        dep_id = await _ensure_department(db, org_id, g.department, caches["dep"])
        before = g.code in caches["group"] or (await db.execute(select(Group.id).where(Group.organization_id == org_id, Group.code == g.code))).scalar_one_or_none() is not None
        await _ensure_group(db, org_id, g.code, name=g.name, external_id=g.external_id, source="platonus", department_id=dep_id, cache=caches["group"])
        out["groups_updated" if before else "groups_created"] += 1
    return out


async def _sync_students(db: AsyncSession, org_id: str, adapter: Any, caches: dict[str, dict], *, group_code: str | None, roles_map: dict[str, Role], actor: str | None) -> dict[str, int]:
    out = {"students_created": 0, "students_updated": 0, "students_skipped": 0}
    for ext in await adapter.fetch_students(group_code=group_code):
        _, st = await upsert_external_user(db, org_id, ext, provider="platonus", roles_map=roles_map, group_cache=caches["group"], dep_cache=caches["dep"], granted_by=actor)
        out[f"students_{st}"] += 1
    return out


async def _sync_disciplines(db: AsyncSession, org_id: str, adapter: Any, *, owner_id: str | None) -> dict[str, int]:
    out = {"courses_created": 0, "courses_updated": 0}
    if owner_id is None:
        owner_id = (await db.execute(select(User.id).join(UserRole, UserRole.user_id == User.id).join(Role, Role.id == UserRole.role_id).where(User.organization_id == org_id, Role.code == RoleCode.ADMIN.value).limit(1))).scalar_one_or_none()
    if owner_id is None:
        raise ValidationFailed("Для импорта дисциплин требуется администратор-владелец курсов")
    for c in await adapter.fetch_disciplines():
        row = (await db.execute(select(Course).where(Course.organization_id == org_id, (Course.external_id == c.external_id) | (Course.code == c.code)))).scalars().first()
        if row is None:
            db.add(Course(organization_id=org_id, code=c.code, title=c.title, description=c.description, owner_id=owner_id, external_id=c.external_id))
            out["courses_created"] += 1
        else:
            row.title, row.external_id = c.title, c.external_id or row.external_id
            db.add(row)
            out["courses_updated"] += 1
    await db.flush()
    return out


async def _sync_exams(db: AsyncSession, org_id: str, adapter: Any, *, owner_id: str | None) -> dict[str, int]:
    """Внешние экзамены создаются как черновики (DRAFT): содержание и политику задаёт преподаватель (ТЗ §8)."""
    from datetime import datetime

    from ..core.states import ExamStatus, ProctoringMode

    out = {"exams_created": 0, "exams_updated": 0}
    if owner_id is None:
        owner_id = (await db.execute(select(User.id).join(UserRole, UserRole.user_id == User.id).join(Role, Role.id == UserRole.role_id).where(User.organization_id == org_id, Role.code == RoleCode.ADMIN.value).limit(1))).scalar_one_or_none()
    if owner_id is None:
        raise ValidationFailed("Для импорта экзаменов требуется администратор-владелец")

    def _dt(v: str | None) -> datetime | None:
        if not v:
            return None
        try:
            return datetime.fromisoformat(v.replace("Z", "+00:00"))
        except ValueError:
            return None

    for e in await adapter.fetch_exams():
        course_id = (await db.execute(select(Course.id).where(Course.organization_id == org_id, Course.external_id == e.course_external_id))).scalar_one_or_none() if e.course_external_id else None
        row = (await db.execute(select(Exam).where(Exam.organization_id == org_id, Exam.external_id == e.external_id))).scalar_one_or_none()
        if row is None:
            db.add(Exam(organization_id=org_id, course_id=course_id, owner_id=owner_id, title=e.title, description=e.description, status=ExamStatus.DRAFT, window_start=_dt(e.starts_at), window_end=_dt(e.ends_at), duration_minutes=e.duration_minutes or 60, proctoring_mode=ProctoringMode.HYBRID, external_id=e.external_id))
            out["exams_created"] += 1
        else:
            if row.status == ExamStatus.DRAFT:
                row.title, row.window_start, row.window_end = e.title, _dt(e.starts_at) or row.window_start, _dt(e.ends_at) or row.window_end
                if e.duration_minutes:
                    row.duration_minutes = e.duration_minutes
                db.add(row)
            out["exams_updated"] += 1
    await db.flush()
    return out


async def _push_results(db: AsyncSession, org_id: str, adapter: Any, *, exam_id: str) -> dict[str, Any]:
    from proctoring_integrations import ResultPush

    exam = (await db.execute(select(Exam).where(Exam.id == exam_id, Exam.organization_id == org_id))).scalar_one_or_none()
    if exam is None:
        raise NotFound("Экзамен не найден")
    if not exam.external_id:
        raise ValidationFailed("У экзамена нет external_id Platonus — результаты некуда передавать")
    rows = (await db.execute(select(ExamSession, User).join(User, User.id == ExamSession.user_id).where(ExamSession.exam_id == exam.id, ExamSession.status == SessionStatus.COMPLETED))).all()
    pushes = []
    for s, u in rows:
        if not u.external_id and not u.student_id:
            continue
        pct = round(s.score / s.max_score * 100, 2) if s.score is not None and s.max_score else None
        pushes.append(ResultPush(student_external_id=u.external_id or u.student_id, exam_external_id=exam.external_id, score=s.score, max_score=s.max_score, percent=pct, status=s.grading_status.value, completed_at=iso(s.completed_at), session_id=s.id, risk_level=s.risk_level))
    res = await adapter.push_results(pushes) if pushes else {"pushed": 0, "accepted": 0, "rejected": []}
    return {"results_pushed": int(res.get("pushed", len(pushes))), "results_accepted": int(res.get("accepted", 0)), "results_rejected": len(res.get("rejected") or []), "results_skipped_no_external_id": len(rows) - len(pushes)}


async def run_platonus_sync(db: AsyncSession, job_id: str) -> SyncJob:
    job = await _load_job(db, job_id)
    if job.status in ("done", "failed"):
        return job
    job.status, job.started_at = "running", utcnow()
    db.add(job)
    await db.flush()
    conn = job.connection
    params = (job.stats or {}).get("params") or {}
    scope = job.job_type.split(".", 1)[1] if "." in job.job_type else "all"
    scopes = ["groups", "students", "disciplines", "exams"] if scope == "all" else [scope]
    stats: dict[str, Any] = {}
    adapter = None
    try:
        adapter = _adapter(conn)
        caches: dict[str, dict] = {"group": {}, "dep": {}}
        roles_map = await _roles_map(db)
        for sc in scopes:
            if sc == "groups":
                stats.update(await _sync_groups(db, job.organization_id, adapter, caches))
            elif sc == "students":
                stats.update(await _sync_students(db, job.organization_id, adapter, caches, group_code=params.get("group_code"), roles_map=roles_map, actor=job.requested_by))
            elif sc == "disciplines":
                stats.update(await _sync_disciplines(db, job.organization_id, adapter, owner_id=job.requested_by))
            elif sc == "exams":
                stats.update(await _sync_exams(db, job.organization_id, adapter, owner_id=job.requested_by))
            elif sc == "results":
                stats.update(await _push_results(db, job.organization_id, adapter, exam_id=params["exam_id"]))
        return await _finish(db, job, stats=stats, error=None)
    except Exception as exc:  # noqa: BLE001
        log.warning("platonus_sync_failed", job_id=job.id, error=type(exc).__name__)
        return await _finish(db, job, stats=stats, error=f"{type(exc).__name__}: {exc}"[:1000])
    finally:
        if adapter is not None:
            try:
                await adapter.close()
            except Exception:  # noqa: BLE001
                pass


async def run_ldap_sync(db: AsyncSession, job_id: str) -> SyncJob:
    job = await _load_job(db, job_id)
    if job.status in ("done", "failed"):
        return job
    job.status, job.started_at = "running", utcnow()
    db.add(job)
    await db.flush()
    params = (job.stats or {}).get("params") or {}
    stats = {"users_created": 0, "users_updated": 0, "users_skipped": 0, "groups": 0}
    adapter = None
    try:
        adapter = _adapter(job.connection)
        caches: dict[str, dict] = {"group": {}, "dep": {}}
        roles_map = await _roles_map(db)
        try:
            for g in await adapter.search_groups():
                await _ensure_group(db, job.organization_id, g.code, name=g.name, external_id=g.external_id, source="ldap", cache=caches["group"])
                stats["groups"] += 1
        except NotImplementedError:
            pass
        for ext in await adapter.search_users(params.get("query")):
            _, st = await upsert_external_user(db, job.organization_id, ext, provider="ldap", roles_map=roles_map, group_cache=caches["group"], dep_cache=caches["dep"], granted_by=job.requested_by)
            stats[f"users_{st}"] += 1
        return await _finish(db, job, stats=stats, error=None)
    except Exception as exc:  # noqa: BLE001
        log.warning("ldap_sync_failed", job_id=job.id, error=type(exc).__name__)
        return await _finish(db, job, stats=stats, error=f"{type(exc).__name__}: {exc}"[:1000])
    finally:
        if adapter is not None:
            try:
                await adapter.close()
            except Exception:  # noqa: BLE001
                pass


async def run_scheduled(db: AsyncSession, *, min_interval: timedelta = timedelta(hours=24)) -> dict[str, int]:
    """Периодический запуск подключений с schedule_cron (допущение: не чаще min_interval; полный cron — ADR)."""
    out = {"started": 0}
    rows = (await db.execute(select(IntegrationConnection).where(IntegrationConnection.is_enabled.is_(True), IntegrationConnection.schedule_cron.is_not(None), IntegrationConnection.provider.in_(("platonus", "ldap"))))).scalars().all()
    now = utcnow()
    for conn in rows:
        if conn.last_sync_at and now - conn.last_sync_at < min_interval:
            continue
        running = (await db.execute(select(SyncJob.id).where(SyncJob.connection_id == conn.id, SyncJob.status.in_(("queued", "running"))))).scalar_one_or_none()
        if running:
            continue
        job = SyncJob(organization_id=conn.organization_id, connection_id=conn.id, job_type="platonus.all" if conn.provider == "platonus" else "ldap.users", status="queued", stats={"params": {"scheduled": True}})
        db.add(job)
        await db.flush()
        await (run_platonus_sync if conn.provider == "platonus" else run_ldap_sync)(db, job.id)
        out["started"] += 1
    return out


# ------------------------------------------------------------------ external login (LDAP / SSO / LTI)
async def resolve_org(db: AsyncSession, slug: str | None) -> Organization:
    stmt = select(Organization).where(Organization.is_active.is_(True))
    if slug:
        stmt = stmt.where(Organization.slug == slug)
    org = (await db.execute(stmt.order_by(Organization.created_at))).scalars().first()
    if org is None:
        raise NotFound("Организация не найдена")
    return org


async def _login_external(db: AsyncSession, org: Organization, ext: Any, *, provider: str, ip: str | None, user_agent: str | None, connection_id: str | None) -> dict[str, Any]:
    from .auth import issue_tokens

    roles_map = await _roles_map(db)
    user, _ = await upsert_external_user(db, org.id, ext, provider=provider, roles_map=roles_map)
    if not user.is_active:
        raise Forbidden("Учётная запись деактивирована", code="user_inactive")
    user.last_login_at = utcnow()
    db.add(user)
    user = (await db.execute(select(User).options(selectinload(User.roles).selectinload(UserRole.role)).where(User.id == user.id))).scalar_one()
    tokens = await issue_tokens(db, user, mfa_passed=False, ip=ip, user_agent=user_agent)
    await write_audit(db, action="auth.login", object_type="user", object_id=user.id, actor_id=user.id, actor_role=user.role_codes[0] if user.role_codes else None, organization_id=org.id, details={"provider": provider, "connection_id": connection_id}, ip=ip, user_agent=user_agent)
    return tokens


async def ldap_login(db: AsyncSession, data: LdapLoginIn, *, ip: str | None, user_agent: str | None) -> dict[str, Any]:
    from proctoring_integrations import AdapterError

    org = await resolve_org(db, data.organization_slug)
    conn = await _pick_connection(db, org.id, ("ldap",), data.connection_id)
    adapter = _adapter(conn)
    try:
        ext = await adapter.authenticate(data.username, data.password)
    except AdapterError as exc:
        raise Unauthorized("Неверные учётные данные или каталог недоступен", code="ldap_auth_failed", details={"reason": type(exc).__name__}) from exc
    finally:
        try:
            await adapter.close()
        except Exception:  # noqa: BLE001
            pass
    return await _login_external(db, org, ext, provider="ldap", ip=ip, user_agent=user_agent, connection_id=conn.id)


def _callback_url(request_base: str, path: str) -> str:
    return f"{request_base.rstrip('/')}{settings.api_prefix}{path}"


async def _issue_exchange_code(org_id: str, user_payload: dict[str, Any]) -> str:
    code = secrets.token_urlsafe(32)
    await store("sso_code", code, {"organization_id": org_id, **user_payload, "issued_at": iso(utcnow())})
    return code


async def oidc_start(db: AsyncSession, *, connection_id: str | None, organization_slug: str | None, request_base: str) -> dict[str, Any]:
    org = await resolve_org(db, organization_slug)
    conn = await _pick_connection(db, org.id, ("oidc",), connection_id)
    adapter = _adapter(conn)
    state, nonce, verifier = secrets.token_urlsafe(24), secrets.token_urlsafe(24), secrets.token_urlsafe(48)
    redirect_uri = (conn.config or {}).get("redirect_uri") or _callback_url(request_base, "/integrations/sso/oidc/callback")
    try:
        url = await adapter.authorization_url(state=state, nonce=nonce, redirect_uri=redirect_uri, code_verifier=verifier)
    except Exception as exc:  # noqa: BLE001
        raise AdapterFailed(f"OIDC-провайдер недоступен ({type(exc).__name__})") from exc
    finally:
        await adapter.close()
    await store("sso_state", state, {"connection_id": conn.id, "organization_id": org.id, "nonce": nonce, "code_verifier": verifier, "redirect_uri": redirect_uri, "provider": "oidc", "issued_at": iso(utcnow())})
    return {"authorization_url": url, "state": state, "provider": "oidc", "connection_id": conn.id}


async def _pop_state(state: str, provider: str) -> dict[str, Any]:
    st = await get_cached("sso_state", state)
    if not st or st.get("used") or st.get("provider") != provider:
        raise Unauthorized("Неизвестный или использованный state", code="sso_state_invalid")
    issued = st.get("issued_at")
    if issued and (utcnow() - _parse_iso(issued)).total_seconds() > SSO_STATE_TTL_S:
        raise Unauthorized("Срок действия state истёк", code="sso_state_expired")
    await store("sso_state", state, {**st, "used": True})
    return st


def _parse_iso(v: str):  # noqa: ANN202
    from datetime import datetime

    return datetime.fromisoformat(v.replace("Z", "+00:00"))


async def oidc_callback(db: AsyncSession, *, code: str, state: str, ip: str | None, user_agent: str | None) -> str:
    """Возвращает одноразовый код обмена; фронтенд получает его через redirect на /auth/sso/callback?code=…"""
    from proctoring_integrations import AdapterError

    st = await _pop_state(state, "oidc")
    conn = await get_connection(db, st["organization_id"], st["connection_id"])
    org = (await db.execute(select(Organization).where(Organization.id == st["organization_id"]))).scalar_one()
    adapter = _adapter(conn)
    try:
        tokens = await adapter.exchange_code(code, redirect_uri=st["redirect_uri"], code_verifier=st.get("code_verifier"), nonce=st.get("nonce"))
        ext = await adapter.userinfo(tokens)
    except AdapterError as exc:
        raise Unauthorized("SSO: провайдер отклонил вход", code="sso_failed", details={"reason": type(exc).__name__}) from exc
    finally:
        await adapter.close()
    roles_map = await _roles_map(db)
    user, _ = await upsert_external_user(db, org.id, ext, provider="oidc", roles_map=roles_map)
    if not user.is_active:
        raise Forbidden("Учётная запись деактивирована", code="user_inactive")
    await write_audit(db, action="auth.sso_callback", object_type="user", object_id=user.id, actor_id=user.id, organization_id=org.id, details={"provider": "oidc", "connection_id": conn.id}, ip=ip, user_agent=user_agent)
    return await _issue_exchange_code(org.id, {"user_id": user.id, "provider": "oidc", "connection_id": conn.id})


async def exchange(db: AsyncSession, code: str, *, ip: str | None, user_agent: str | None) -> dict[str, Any]:
    from .auth import issue_tokens

    payload = await get_cached("sso_code", code)
    if not payload or payload.get("used"):
        raise Unauthorized("Код обмена недействителен или уже использован", code="sso_code_invalid")
    if (utcnow() - _parse_iso(payload["issued_at"])).total_seconds() > SSO_STATE_TTL_S:
        raise Unauthorized("Срок действия кода обмена истёк", code="sso_code_expired")
    await store("sso_code", code, {**payload, "used": True})
    user = (await db.execute(select(User).options(selectinload(User.roles).selectinload(UserRole.role)).where(User.id == payload["user_id"]))).scalar_one_or_none()
    if user is None or not user.is_active:
        raise Unauthorized("Пользователь не найден или деактивирован", code="user_inactive")
    user.last_login_at = utcnow()
    db.add(user)
    tokens = await issue_tokens(db, user, mfa_passed=False, ip=ip, user_agent=user_agent)
    await write_audit(db, action="auth.login", object_type="user", object_id=user.id, actor_id=user.id, actor_role=user.role_codes[0] if user.role_codes else None, organization_id=user.organization_id, details={"provider": payload.get("provider"), "connection_id": payload.get("connection_id"), "exam_id": payload.get("exam_id")}, ip=ip, user_agent=user_agent)
    if payload.get("exam_id"):
        tokens["exam_id"] = payload["exam_id"]
    return tokens


# ------------------------------------------------------------------ SAML
async def saml_metadata(db: AsyncSession, *, connection_id: str | None, organization_slug: str | None) -> str:
    from proctoring_integrations import AdapterError

    org = await resolve_org(db, organization_slug)
    conn = await _pick_connection(db, org.id, ("saml",), connection_id)
    try:
        return _adapter(conn).metadata()
    except AdapterError as exc:
        raise ValidationFailed(str(exc)) from exc


async def saml_start(db: AsyncSession, *, connection_id: str | None, organization_slug: str | None, request_base: str) -> dict[str, Any]:
    from proctoring_integrations import AdapterError

    org = await resolve_org(db, organization_slug)
    conn = await _pick_connection(db, org.id, ("saml",), connection_id)
    state = secrets.token_urlsafe(24)
    acs = ((conn.config or {}).get("sp") or {}).get("acs_url") or _callback_url(request_base, "/integrations/sso/saml/acs")
    try:
        url = _adapter(conn).login_url(relay_state=state, acs_url=acs)
    except AdapterError as exc:
        raise AdapterFailed(str(exc)) from exc
    await store("sso_state", state, {"connection_id": conn.id, "organization_id": org.id, "provider": "saml", "acs_url": acs, "issued_at": iso(utcnow())})
    return {"authorization_url": url, "state": state, "provider": "saml", "connection_id": conn.id}


async def saml_acs(db: AsyncSession, *, saml_response: str, relay_state: str | None, ip: str | None, user_agent: str | None, request_base: str) -> str:
    from proctoring_integrations import AdapterError

    if not relay_state:
        raise Unauthorized("RelayState отсутствует", code="sso_state_invalid")
    st = await _pop_state(relay_state, "saml")
    conn = await get_connection(db, st["organization_id"], st["connection_id"])
    try:
        ext = _adapter(conn).process_response(saml_response=saml_response, acs_url=st.get("acs_url") or _callback_url(request_base, "/integrations/sso/saml/acs"), relay_state=relay_state)
    except AdapterError as exc:
        raise Unauthorized("SAML: ответ IdP не принят", code="sso_failed", details={"reason": type(exc).__name__}) from exc
    roles_map = await _roles_map(db)
    user, _ = await upsert_external_user(db, st["organization_id"], ext, provider="saml", roles_map=roles_map)
    if not user.is_active:
        raise Forbidden("Учётная запись деактивирована", code="user_inactive")
    await write_audit(db, action="auth.sso_callback", object_type="user", object_id=user.id, actor_id=user.id, organization_id=st["organization_id"], details={"provider": "saml", "connection_id": conn.id}, ip=ip, user_agent=user_agent)
    return await _issue_exchange_code(st["organization_id"], {"user_id": user.id, "provider": "saml", "connection_id": conn.id})


# ------------------------------------------------------------------ LTI 1.3
async def _lti_connections(db: AsyncSession, organization_slug: str | None) -> list[IntegrationConnection]:
    stmt = select(IntegrationConnection).where(IntegrationConnection.provider.in_(LTI_PROVIDERS), IntegrationConnection.is_enabled.is_(True))
    if organization_slug:
        org = await resolve_org(db, organization_slug)
        stmt = stmt.where(IntegrationConnection.organization_id == org.id)
    return list((await db.execute(stmt.order_by(IntegrationConnection.created_at))).scalars().all())


async def lti_jwks(db: AsyncSession, *, connection_id: str | None, organization_slug: str | None) -> dict[str, Any]:
    from proctoring_integrations import AdapterError

    conns = await _lti_connections(db, organization_slug)
    if connection_id:
        conns = [c for c in conns if c.id == connection_id]
    keys: list[dict[str, Any]] = []
    for c in conns:
        try:
            keys.extend(_adapter(c).jwks().get("keys", []))
        except (AdapterError, ValidationFailed):
            continue
    return {"keys": keys}


async def lti_login(db: AsyncSession, params: dict[str, Any], *, organization_slug: str | None) -> str:
    from proctoring_integrations import AdapterError

    iss = params.get("iss")
    conn = next((c for c in await _lti_connections(db, organization_slug) if (c.config or {}).get("issuer") == iss and (not params.get("client_id") or (c.config or {}).get("client_id") == params.get("client_id"))), None)
    if conn is None:
        raise NotFound("LTI: платформа (iss) не зарегистрирована")
    state, nonce = secrets.token_urlsafe(24), secrets.token_urlsafe(24)
    try:
        url = _adapter(conn).login_init_url(params, state=state, nonce=nonce)
    except AdapterError as exc:
        raise ValidationFailed(str(exc)) from exc
    await store("sso_state", state, {"connection_id": conn.id, "organization_id": conn.organization_id, "provider": "lti", "nonce": nonce, "issued_at": iso(utcnow())})
    return url


async def lti_launch(db: AsyncSession, *, id_token: str, state: str, ip: str | None, user_agent: str | None) -> tuple[str, dict[str, Any]]:
    from proctoring_integrations import AdapterError, ExternalUser

    st = await _pop_state(state, "lti")
    conn = await get_connection(db, st["organization_id"], st["connection_id"])
    try:
        claims = _adapter(conn).validate_launch(id_token, nonce=st["nonce"])
    except AdapterError as exc:
        raise Unauthorized("LTI: launch не прошёл проверку", code="lti_failed", details={"reason": type(exc).__name__}) from exc
    email = claims.get("email") or f"{claims['sub']}@lti.{conn.id[:8]}.invalid"
    ext = ExternalUser(external_id=claims["sub"], email=email, full_name=claims.get("name") or email, roles=[claims.get("role") or "student"], attributes={"lti_deployment_id": claims.get("deployment_id") or ""})
    roles_map = await _roles_map(db)
    user, _ = await upsert_external_user(db, conn.organization_id, ext, provider="lti", roles_map=roles_map)
    if not user.is_active:
        raise Forbidden("Учётная запись деактивирована", code="user_inactive")
    exam_id = claims.get("exam_id")
    if exam_id and (await db.execute(select(Exam.id).where(Exam.id == exam_id, Exam.organization_id == conn.organization_id))).scalar_one_or_none() is None:
        exam_id = None
    await write_audit(db, action="auth.lti_launch", object_type="user", object_id=user.id, actor_id=user.id, organization_id=conn.organization_id, details={"connection_id": conn.id, "exam_id": exam_id, "message_type": claims.get("message_type")}, ip=ip, user_agent=user_agent)
    code = await _issue_exchange_code(conn.organization_id, {"user_id": user.id, "provider": "lti", "connection_id": conn.id, "exam_id": exam_id})
    return code, {"exam_id": exam_id, "return_url": claims.get("return_url")}

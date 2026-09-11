"""Системные настройки, retention policy, consent notice, сводка администратора (ТЗ §10, §21, §22).

Секретные значения (is_secret) маскируются в ответах и в аудите; сами секреты рекомендуется хранить в Vault/K8s Secrets
и ссылаться на них (env:/file:), см. ADR-008.
"""

from __future__ import annotations

from typing import Any

from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..api.deps import CurrentUser
from ..core.audit import write_audit
from ..core.config import settings as app_settings
from ..core.errors import ValidationFailed
from ..core.states import SessionStatus
from ..core.time import utcnow
from ..models.admin import AIProfile, IntegrationConnection, Notification, ProctoringPolicy, RetentionRule, SystemSetting
from ..models.auth import Role, User, UserRole
from ..models.exam import Exam, ExamSession
from ..models.proctoring import Appeal, Incident
from ..schemas.admin import RETENTION_TARGETS, ConsentNoticePut, RetentionRuleIn, SettingIn

MASK = "***"
CONSENT_KEY = "consent_notice"
DEFAULT_CONSENT = {
    "version": "2026-09",
    "scopes": ["camera", "mic", "screen"],
    "text": {
        "ru": "Во время экзамена ведётся AI-прокторинг: камера, микрофон и экран анализируются локально в браузере; на сервер передаются только события и короткие фрагменты evidence. Единичный AI-сигнал не является нарушением — решение принимает человек.",
        "kk": "Емтихан кезінде AI-прокторинг жүргізіледі: камера, микрофон және экран браузерде жергілікті талданады; серверге тек оқиғалар мен қысқа evidence үзінділері жіберіледі. Жалғыз AI-сигнал бұзушылық емес — шешімді адам қабылдайды.",
        "en": "AI proctoring is active during the exam: camera, microphone and screen are analysed locally in the browser; only events and short evidence clips are sent to the server. A single AI signal is not a violation — a human makes the decision.",
    },
}


def _mask(row: SystemSetting) -> Any:
    return MASK if row.is_secret else row.value


def setting_out(row: SystemSetting) -> dict[str, Any]:
    return {"key": row.key, "value": _mask(row), "is_secret": row.is_secret, "scope": "global" if row.organization_id is None else "organization", "updated_by": row.updated_by, "updated_at": row.updated_at}


async def list_settings(db: AsyncSession, user: CurrentUser) -> list[dict[str, Any]]:
    rows = (await db.execute(select(SystemSetting).where(or_(SystemSetting.organization_id == user.organization_id, SystemSetting.organization_id.is_(None))).order_by(SystemSetting.key, SystemSetting.organization_id.is_(None)))).scalars().all()
    merged: dict[str, SystemSetting] = {}
    for r in rows:
        if r.key not in merged or r.organization_id is not None:
            merged[r.key] = r
    return [setting_out(r) for r in merged.values()]


async def get_setting(db: AsyncSession, organization_id: str | None, key: str) -> SystemSetting | None:
    stmt = select(SystemSetting).where(SystemSetting.key == key, or_(SystemSetting.organization_id == organization_id, SystemSetting.organization_id.is_(None))).order_by(SystemSetting.organization_id.is_(None))
    return (await db.execute(stmt)).scalars().first()


async def put_settings(db: AsyncSession, user: CurrentUser, items: list[SettingIn]) -> list[dict[str, Any]]:
    keys = [i.key for i in items]
    if len(set(keys)) != len(keys):
        raise ValidationFailed("Ключи настроек не должны повторяться")
    existing = {r.key: r for r in (await db.execute(select(SystemSetting).where(SystemSetting.organization_id == user.organization_id, SystemSetting.key.in_(keys)))).scalars().all()}
    old_values: dict[str, Any] = {}
    new_values: dict[str, Any] = {}
    out = []
    for item in items:
        row = existing.get(item.key)
        if row is None:
            row = SystemSetting(organization_id=user.organization_id, key=item.key)
            old_values[item.key] = None
        else:
            old_values[item.key] = MASK if (row.is_secret or item.is_secret) else row.value
        row.value = item.value if isinstance(item.value, dict) else {"value": item.value}
        row.is_secret, row.updated_by = item.is_secret, user.id
        db.add(row)
        new_values[item.key] = MASK if item.is_secret else row.value
        out.append(row)
    await db.flush()
    await write_audit(db, action="settings.update", object_type="system_setting", object_id=None, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values=old_values, new_values=new_values, ip=user.ip, user_agent=user.user_agent)
    return [setting_out(r) for r in out]


# ------------------------------------------------------------------ retention
def retention_out(r: RetentionRule) -> dict[str, Any]:
    return {"target": r.target, "days": r.days, "keep_confirmed_incidents": r.keep_confirmed_incidents, "legal_hold_days": r.legal_hold_days, "min_quality": r.min_quality, "scope": "global" if r.organization_id is None else "organization", "updated_by": r.updated_by}


async def list_retention(db: AsyncSession, organization_id: str) -> list[dict[str, Any]]:
    rows = (await db.execute(select(RetentionRule).where(or_(RetentionRule.organization_id == organization_id, RetentionRule.organization_id.is_(None))))).scalars().all()
    merged: dict[str, RetentionRule] = {}
    for r in rows:
        if r.target not in merged or r.organization_id is not None:
            merged[r.target] = r
    return [retention_out(merged[t]) for t in RETENTION_TARGETS if t in merged] + [retention_out(r) for t, r in merged.items() if t not in RETENTION_TARGETS]


async def put_retention(db: AsyncSession, user: CurrentUser, rules: list[RetentionRuleIn]) -> list[dict[str, Any]]:
    targets = [r.target for r in rules]
    if len(set(targets)) != len(targets):
        raise ValidationFailed("target не должен повторяться")
    existing = {r.target: r for r in (await db.execute(select(RetentionRule).where(RetentionRule.organization_id == user.organization_id, RetentionRule.target.in_(targets)))).scalars().all()}
    old_values, new_values = {}, {}
    for item in rules:
        row = existing.get(item.target)
        old_values[item.target] = {"days": row.days, "keep_confirmed_incidents": row.keep_confirmed_incidents, "legal_hold_days": row.legal_hold_days} if row else None
        if row is None:
            row = RetentionRule(organization_id=user.organization_id, target=item.target)
        row.days, row.keep_confirmed_incidents, row.legal_hold_days, row.min_quality, row.updated_by = item.days, item.keep_confirmed_incidents, item.legal_hold_days, item.min_quality, user.id
        db.add(row)
        new_values[item.target] = {"days": item.days, "keep_confirmed_incidents": item.keep_confirmed_incidents, "legal_hold_days": item.legal_hold_days, "min_quality": item.min_quality}
    await db.flush()
    await write_audit(db, action="retention.update", object_type="retention_rule", object_id=None, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values=old_values, new_values=new_values, ip=user.ip, user_agent=user.user_agent)
    return await list_retention(db, user.organization_id)


# ------------------------------------------------------------------ consent notice
async def get_consent_notice(db: AsyncSession, organization_id: str | None) -> dict[str, Any]:
    row = await get_setting(db, organization_id, CONSENT_KEY)
    if row is None or not row.value:
        return {**DEFAULT_CONSENT, "updated_at": None, "scope": "default"}
    v = dict(row.value)
    return {"version": v.get("version") or DEFAULT_CONSENT["version"], "text": {**DEFAULT_CONSENT["text"], **(v.get("text") or {})}, "scopes": v.get("scopes") or DEFAULT_CONSENT["scopes"], "updated_at": row.updated_at, "scope": "global" if row.organization_id is None else "organization"}


async def put_consent_notice(db: AsyncSession, user: CurrentUser, data: ConsentNoticePut) -> dict[str, Any]:
    row = (await db.execute(select(SystemSetting).where(SystemSetting.organization_id == user.organization_id, SystemSetting.key == CONSENT_KEY))).scalar_one_or_none()
    old = dict(row.value) if row and row.value else None
    if row is None:
        row = SystemSetting(organization_id=user.organization_id, key=CONSENT_KEY, is_secret=False)
    row.value = {"version": data.version, "text": data.text, "scopes": data.scopes}
    row.updated_by = user.id
    db.add(row)
    await db.flush()
    await write_audit(db, action="consent_notice.update", object_type="system_setting", object_id=CONSENT_KEY, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values=old, new_values=row.value, ip=user.ip, user_agent=user.user_agent)
    return await get_consent_notice(db, user.organization_id)


# ------------------------------------------------------------------ summary
async def _count(db: AsyncSession, stmt) -> int:  # noqa: ANN001
    return int((await db.execute(select(func.count()).select_from(stmt.subquery()))).scalar_one() or 0)


async def summary(db: AsyncSession, user: CurrentUser) -> dict[str, Any]:
    org = user.organization_id
    users_by_role = dict((await db.execute(select(Role.code, func.count(func.distinct(User.id))).join(UserRole, UserRole.role_id == Role.id).join(User, User.id == UserRole.user_id).where(User.organization_id == org).group_by(Role.code))).all())
    users = {"total": await _count(db, select(User.id).where(User.organization_id == org)), "active": await _count(db, select(User.id).where(User.organization_id == org, User.is_active.is_(True))), **{k: int(v) for k, v in users_by_role.items()}}
    exams = {str(k.value if hasattr(k, "value") else k): int(v) for k, v in (await db.execute(select(Exam.status, func.count()).where(Exam.organization_id == org).group_by(Exam.status))).all()}
    sessions = {str(k.value if hasattr(k, "value") else k): int(v) for k, v in (await db.execute(select(ExamSession.status, func.count()).where(ExamSession.organization_id == org).group_by(ExamSession.status))).all()}
    sessions["active"] = sessions.get(SessionStatus.IN_PROGRESS.value, 0) + sessions.get(SessionStatus.TEMP_OFFLINE.value, 0)
    incidents = {str(k.value if hasattr(k, "value") else k): int(v) for k, v in (await db.execute(select(Incident.status, func.count()).where(Incident.organization_id == org, Incident.is_technical.is_(False)).group_by(Incident.status))).all()}
    incidents["pending_review"] = sum(incidents.get(s, 0) for s in ("NEW", "AUTO_GROUPED", "NEEDS_REVIEW", "APPEALED"))
    appeals = {str(k.value if hasattr(k, "value") else k): int(v) for k, v in (await db.execute(select(Appeal.status, func.count()).where(Appeal.organization_id == org).group_by(Appeal.status))).all()}
    notifications = {str(k): int(v) for k, v in (await db.execute(select(Notification.status, func.count()).where(Notification.organization_id == org).group_by(Notification.status))).all()}
    conns = (await db.execute(select(IntegrationConnection).where(IntegrationConnection.organization_id == org).order_by(IntegrationConnection.provider))).scalars().all()
    policies = {"active": await _count(db, select(ProctoringPolicy.id).where(or_(ProctoringPolicy.organization_id == org, ProctoringPolicy.organization_id.is_(None)), ProctoringPolicy.is_active.is_(True))), "templates": await _count(db, select(ProctoringPolicy.id).where(ProctoringPolicy.organization_id.is_(None), ProctoringPolicy.is_template.is_(True)))}
    profiles = {"system": await _count(db, select(AIProfile.id).where(AIProfile.organization_id.is_(None), AIProfile.is_active.is_(True))), "custom": await _count(db, select(AIProfile.id).where(AIProfile.organization_id == org, AIProfile.is_active.is_(True)))}
    return {
        "organization_id": org, "version": app_settings.app_version, "environment": app_settings.app_env, "saas_mode": app_settings.saas_mode,
        "users": users, "exams": exams, "sessions": sessions, "incidents": incidents, "appeals": appeals, "notifications": notifications,
        "integrations": [{"id": c.id, "provider": c.provider, "name": c.name, "is_enabled": c.is_enabled, "status": c.status, "last_sync_at": c.last_sync_at} for c in conns],
        "policies": policies, "ai_profiles": profiles, "server_time": utcnow(),
    }

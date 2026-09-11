"""AI-модели/версии и профили чувствительности Risk Engine (ТЗ §10, §15, §32).

Системные профили low/balanced/strict (organization_id=None) — только чтение; custom создаётся копией с изменениями,
каждое изменение — новая версия custom-N с автором и change_note (ТЗ §15: version id, дата, автор).
"""

from __future__ import annotations

import re
import uuid
from typing import Any

from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..api.deps import CurrentUser
from ..core.audit import write_audit
from ..core.errors import Forbidden, NotFound, ValidationFailed
from ..core.states import event_catalog
from ..core.time import iso, utcnow
from ..models.admin import AIModel, AIModelVersion, AIProfile, SystemSetting
from ..schemas.ai import AIModelUpdate, AIModelVersionCreate, AIProfileCreate, AIProfileUpdate
from . import risk as risk_service

MODEL_BACKENDS = frozenset({"webgpu", "webgl", "wasm", "cpu"})  # webgl — TF.js (face-api.js, COCO-SSD; ADR-022)

SYSTEM_KINDS = ("low", "balanced", "strict")
DEFAULT_SETTING_KEY = "ai.default_profile_id"
META_KEYS = frozenset({"id", "version", "name", "created_at", "author", "rule_version", "disabled_signals", "lineage_id"})
NUMERIC_RANGES: dict[str, tuple[float, float]] = {
    "window_seconds": (10, 3600), "decay_tau_seconds": (1, 3600), "smoothing_alpha": (0, 1), "min_quality": (0, 1), "confirmation_multiplier": (0.1, 10),
    "evidence_trigger": (0, 1), "incident_merge_gap_seconds": (0, 600), "severity_escalation_min_families": (1, 10), "evidence_pre_seconds": (5, 10), "evidence_post_seconds": (5, 10),
}
_CUSTOM_RE = re.compile(r"^custom-(\d+)$")


def _doc() -> dict[str, Any]:
    from risk_engine import load_profiles_document

    return load_profiles_document()


def signal_names(category: str | None = None) -> set[str]:
    return {n for n, s in _doc().get("signals", {}).items() if category is None or s.get("category", "academic") == category}


def validate_profile_config(cfg: dict[str, Any]) -> dict[str, Any]:
    """Проверка custom-конфигурации по packages/risk-engine/profiles.json (ключи, диапазоны, сигналы)."""
    allowed = set(_doc()["profiles"]["balanced"].keys()) | META_KEYS
    unknown = set(cfg) - allowed
    if unknown:
        raise ValidationFailed(f"Неизвестные параметры профиля: {', '.join(sorted(unknown))}", details={"allowed": sorted(allowed - META_KEYS)})
    for key, (lo, hi) in NUMERIC_RANGES.items():
        v = cfg.get(key)
        if v is None:
            continue
        if isinstance(v, bool) or not isinstance(v, int | float) or v < lo or v > hi:
            raise ValidationFailed(f"{key}: допустимый диапазон {lo}–{hi}")
    academic, technical = signal_names("academic"), signal_names("technical")
    for field, allowed_signals in (("weights", academic), ("technical_weights", technical)):
        w = cfg.get(field)
        if w is None:
            continue
        if not isinstance(w, dict):
            raise ValidationFailed(f"{field}: ожидается словарь {{сигнал: вес}}")
        bad = set(w) - allowed_signals
        if bad:
            raise ValidationFailed(f"{field}: неизвестные сигналы: {', '.join(sorted(bad))}", details={"allowed": sorted(allowed_signals)})
        for s, v in w.items():
            if isinstance(v, bool) or not isinstance(v, int | float) or not 0 <= v <= 1:
                raise ValidationFailed(f"{field}.{s}: вес должен быть в диапазоне 0–1")
    gammas = cfg.get("gammas")
    if gammas is not None:
        if not isinstance(gammas, list):
            raise ValidationFailed("gammas: ожидается список {a, b, gamma}")
        for g in gammas:
            if not isinstance(g, dict) or g.get("a") not in academic or g.get("b") not in academic or g.get("a") == g.get("b"):
                raise ValidationFailed("gammas: a и b должны быть разными academic-сигналами")
            gv = g.get("gamma")
            if isinstance(gv, bool) or not isinstance(gv, int | float) or not 0 <= gv <= 1:
                raise ValidationFailed("gammas.gamma: диапазон 0–1")
    levels = cfg.get("levels")
    if levels is not None:
        if not isinstance(levels, dict) or set(levels) != {"medium", "high"}:
            raise ValidationFailed("levels: требуются пороги medium и high")
        m, h = levels["medium"], levels["high"]
        if not all(isinstance(x, int | float) and not isinstance(x, bool) and 0 < x <= 1 for x in (m, h)) or m >= h:
            raise ValidationFailed("levels: 0 < medium < high ≤ 1")
    ds = cfg.get("disabled_signals")
    if ds is not None and (not isinstance(ds, list) or set(ds) - (academic | technical)):
        raise ValidationFailed("disabled_signals: неизвестные сигналы")
    return cfg


def _check_disabled(signals: list[str]) -> list[str]:
    bad = set(signals) - signal_names()
    if bad:
        raise ValidationFailed(f"Неизвестные сигналы: {', '.join(sorted(bad))}")
    return sorted(set(signals))


# ------------------------------------------------------------------ models
async def list_models(db: AsyncSession) -> list[AIModel]:
    return list((await db.execute(select(AIModel).order_by(AIModel.code))).scalars().unique().all())


async def get_model(db: AsyncSession, model_id: str) -> AIModel:
    row = (await db.execute(select(AIModel).where(or_(AIModel.id == model_id, AIModel.code == model_id)))).scalar_one_or_none()
    if row is None:
        raise NotFound("AI-модель не найдена")
    return row


def model_out(m: AIModel) -> dict[str, Any]:
    versions = sorted(m.versions, key=lambda v: v.created_at)
    active = next((v.version for v in versions if v.is_active), None)
    return {"id": m.id, "code": m.code, "name": m.name, "task": m.task, "vendor": m.vendor, "runtime": m.runtime, "description": m.description, "limitations": m.limitations, "versions": versions, "active_version": active}


async def active_versions(db: AsyncSession) -> dict[str, str]:
    """Активные версии по коду модели — фиксируются в session.model_versions при старте (ТЗ §22)."""
    rows = (await db.execute(select(AIModel.code, AIModelVersion.version).join(AIModelVersion, AIModelVersion.model_id == AIModel.id).where(AIModelVersion.is_active.is_(True)))).all()
    return {code: version for code, version in rows}


async def update_model(db: AsyncSession, user: CurrentUser, model_id: str, data: AIModelUpdate) -> AIModel:
    m = await get_model(db, model_id)
    changes = data.model_dump(exclude_unset=True)
    old = {k: getattr(m, k) for k in changes}
    for k, v in changes.items():
        setattr(m, k, v)
    db.add(m)
    await write_audit(db, action="ai_model.update", object_type="ai_model", object_id=m.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values=old, new_values=changes, ip=user.ip, user_agent=user.user_agent)
    return m


async def add_version(db: AsyncSession, user: CurrentUser, model_id: str, data: AIModelVersionCreate) -> AIModelVersion:
    m = await get_model(db, model_id)
    if any(v.version == data.version for v in m.versions):
        raise ValidationFailed("Версия с таким идентификатором уже существует")
    if data.supported_backends and set(data.supported_backends) - MODEL_BACKENDS:
        raise ValidationFailed("supported_backends: допустимо webgpu|webgl|wasm|cpu")
    v = AIModelVersion(model_id=m.id, version=data.version, artifact_url=data.artifact_url, sha256=data.sha256, size_bytes=data.size_bytes, metrics=data.metrics, thresholds=data.thresholds, supported_backends=data.supported_backends, notes=data.notes, is_active=False, released_at=utcnow())
    db.add(v)
    await db.flush()
    await write_audit(db, action="ai_model.version_create", object_type="ai_model_version", object_id=v.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, new_values={"model": m.code, "version": v.version, "sha256": v.sha256, "metrics": v.metrics}, ip=user.ip, user_agent=user.user_agent)
    if data.activate:
        await activate_version(db, user, m.id, v.id)
    db.expire(m, ["versions"])
    return v


async def activate_version(db: AsyncSession, user: CurrentUser, model_id: str, version_id: str) -> AIModelVersion:
    m = await get_model(db, model_id)
    target = next((v for v in m.versions if v.id == version_id or v.version == version_id), None)
    if target is None:
        raise NotFound("Версия модели не найдена")
    previous = next((v.version for v in m.versions if v.is_active), None)
    for v in m.versions:
        v.is_active = v.id == target.id
        db.add(v)
    await db.flush()
    await write_audit(db, action="ai_model.version_activate", object_type="ai_model", object_id=m.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values={"active_version": previous}, new_values={"active_version": target.version}, ip=user.ip, user_agent=user.user_agent)
    return target


# ------------------------------------------------------------------ profiles
def _visible(user: CurrentUser):  # noqa: ANN202
    return or_(AIProfile.organization_id == user.organization_id, AIProfile.organization_id.is_(None))


async def get_profile(db: AsyncSession, user: CurrentUser, profile_id: str) -> AIProfile:
    row = (await db.execute(select(AIProfile).where(AIProfile.id == profile_id, _visible(user)))).scalar_one_or_none()
    if row is None:
        raise NotFound("AI-профиль не найден")
    return row


def is_system(p: AIProfile) -> bool:
    return p.organization_id is None and p.kind in SYSTEM_KINDS


async def org_default_id(db: AsyncSession, organization_id: str) -> str | None:
    row = (await db.execute(select(SystemSetting).where(SystemSetting.organization_id == organization_id, SystemSetting.key == DEFAULT_SETTING_KEY))).scalar_one_or_none()
    return (row.value or {}).get("profile_id") if row else None


async def list_profiles(db: AsyncSession, user: CurrentUser, *, include_inactive: bool = False, kind: str | None = None) -> list[dict[str, Any]]:
    stmt = select(AIProfile).where(_visible(user))
    if not include_inactive:
        stmt = stmt.where(AIProfile.is_active.is_(True))
    if kind:
        stmt = stmt.where(AIProfile.kind == kind)
    rows = (await db.execute(stmt.order_by(AIProfile.organization_id.is_not(None), AIProfile.kind, AIProfile.created_at.desc()))).scalars().all()
    default_id = await org_default_id(db, user.organization_id)
    return [profile_out(p, default_id) for p in rows]


def profile_out(p: AIProfile, default_id: str | None) -> dict[str, Any]:
    is_default = (p.id == default_id) if default_id else (p.is_default and p.organization_id is None)
    return {**{k: getattr(p, k) for k in ("id", "organization_id", "name", "kind", "version", "rule_version", "config", "disabled_signals", "is_active", "created_by", "change_note", "created_at", "updated_at")}, "is_default": is_default, "is_system": is_system(p)}


def _next_custom_version(previous: str | None) -> str:
    m = _CUSTOM_RE.match(previous or "")
    return f"custom-{int(m.group(1)) + 1}" if m else "custom-1"


def _build_config(base_cfg: dict[str, Any], overrides: dict[str, Any], *, name: str, version: str, author: str, disabled: list[str], lineage_id: str) -> dict[str, Any]:
    cfg = {k: v for k, v in base_cfg.items() if k not in META_KEYS}
    for k, v in overrides.items():
        if k in META_KEYS:
            continue
        if isinstance(v, dict) and isinstance(cfg.get(k), dict) and k in ("weights", "technical_weights", "levels"):
            cfg[k] = {**cfg[k], **v}
        else:
            cfg[k] = v
    cfg = validate_profile_config(cfg)
    cfg.update({"id": lineage_id, "version": version, "name": name, "created_at": iso(utcnow()), "author": author, "disabled_signals": disabled})
    return cfg


async def create_profile(db: AsyncSession, user: CurrentUser, data: AIProfileCreate) -> AIProfile:
    base: AIProfile | None
    if data.base in SYSTEM_KINDS:
        base = (await db.execute(select(AIProfile).where(AIProfile.organization_id.is_(None), AIProfile.kind == data.base, AIProfile.is_active.is_(True)).order_by(AIProfile.created_at.desc()))).scalars().first()
        if base is None:
            raise ValidationFailed("Системный профиль не найден; выполните bootstrap")
    else:
        base = await get_profile(db, user, data.base)
    disabled = _check_disabled(data.disabled_signals)
    version, new_id = "custom-1", str(uuid.uuid4())
    config = _build_config(base.config, data.config, name=data.name, version=version, author=user.id, disabled=disabled, lineage_id=new_id)
    row = AIProfile(id=new_id, organization_id=user.organization_id, name=data.name, kind="custom", version=version, rule_version=base.rule_version or _doc().get("rule_version"), config=config, disabled_signals=disabled, is_active=True, is_default=False, created_by=user.id, change_note=data.change_note or f"Создан на основе {base.kind} ({base.version})")
    db.add(row)
    await db.flush()
    await write_audit(db, action="ai_profile.create", object_type="ai_profile", object_id=row.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, new_values={"name": row.name, "version": row.version, "base": base.version, "overrides": data.config, "disabled_signals": disabled, "change_note": row.change_note}, ip=user.ip, user_agent=user.user_agent)
    return row


async def update_profile(db: AsyncSession, user: CurrentUser, profile_id: str, data: AIProfileUpdate) -> AIProfile:
    old = await get_profile(db, user, profile_id)
    if is_system(old) or old.organization_id is None:
        raise Forbidden("Системные профили Low/Balanced/Strict только для чтения; создайте custom-профиль", code="system_profile")
    if not old.is_active:
        raise ValidationFailed("Изменять можно только актуальную версию профиля")
    changes = data.model_dump(exclude_unset=True)
    if not {"name", "config", "disabled_signals"} & set(changes):
        raise ValidationFailed("Нет изменений")
    disabled = _check_disabled(changes["disabled_signals"]) if changes.get("disabled_signals") is not None else list(old.disabled_signals or [])
    name = changes.get("name") or old.name
    version = _next_custom_version(old.version)
    lineage = (old.config or {}).get("lineage_id") or (old.config or {}).get("id") or old.id
    new = AIProfile(organization_id=old.organization_id, name=name, kind="custom", version=version, rule_version=old.rule_version, disabled_signals=disabled, is_active=True, is_default=False, created_by=user.id, change_note=data.change_note)
    new.config = _build_config(old.config, changes.get("config") or {}, name=name, version=version, author=user.id, disabled=disabled, lineage_id=lineage)
    new.config["lineage_id"] = lineage
    old.is_active = False
    db.add_all([old, new])
    await db.flush()
    default_id = await org_default_id(db, user.organization_id)
    if default_id == old.id:
        await _write_default(db, user.organization_id, new.id, actor=user.id)
    await write_audit(db, action="ai_profile.update", object_type="ai_profile", object_id=new.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values={"version": old.version, "config": {k: v for k, v in (old.config or {}).items() if k not in META_KEYS}, "disabled_signals": old.disabled_signals}, new_values={"version": new.version, "config": {k: v for k, v in new.config.items() if k not in META_KEYS}, "disabled_signals": disabled, "change_note": data.change_note}, details={"previous_id": old.id}, ip=user.ip, user_agent=user.user_agent)
    return new


async def deactivate_profile(db: AsyncSession, user: CurrentUser, profile_id: str) -> AIProfile:
    row = await get_profile(db, user, profile_id)
    if is_system(row) or row.organization_id is None:
        raise Forbidden("Системные профили нельзя удалить", code="system_profile")
    row.is_active = False
    db.add(row)
    if await org_default_id(db, user.organization_id) == row.id:
        await _write_default(db, user.organization_id, None, actor=user.id)
    await write_audit(db, action="ai_profile.deactivate", object_type="ai_profile", object_id=row.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values={"is_active": True}, new_values={"is_active": False}, ip=user.ip, user_agent=user.user_agent)
    return row


async def _write_default(db: AsyncSession, organization_id: str, profile_id: str | None, *, actor: str) -> None:
    row = (await db.execute(select(SystemSetting).where(SystemSetting.organization_id == organization_id, SystemSetting.key == DEFAULT_SETTING_KEY))).scalar_one_or_none()
    if row is None:
        row = SystemSetting(organization_id=organization_id, key=DEFAULT_SETTING_KEY, is_secret=False)
    row.value, row.updated_by = {"profile_id": profile_id}, actor
    db.add(row)
    await db.flush()


async def set_default(db: AsyncSession, user: CurrentUser, profile_id: str) -> AIProfile:
    row = await get_profile(db, user, profile_id)
    if not row.is_active:
        raise ValidationFailed("Неактивный профиль нельзя сделать умолчанием")
    previous = await org_default_id(db, user.organization_id)
    await _write_default(db, user.organization_id, row.id, actor=user.id)
    await write_audit(db, action="ai_profile.set_default", object_type="ai_profile", object_id=row.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values={"profile_id": previous}, new_values={"profile_id": row.id, "version": row.version}, ip=user.ip, user_agent=user.user_agent)
    return row


def preview(profile: AIProfile, events: list[dict[str, Any]], *, disabled_signals: set[str] | None = None, at: float | None = None, step: float = 5.0) -> dict[str, Any]:
    cfg = dict(profile.config or {})
    cfg.setdefault("id", profile.kind if is_system(profile) else profile.id)
    cfg.setdefault("version", profile.version)
    disabled = set(profile.disabled_signals or []) | set(disabled_signals or [])
    return risk_service.preview(profile.kind if is_system(profile) else cfg, events, disabled_signals=disabled or None, at=at, step=step)


def catalog() -> dict[str, Any]:
    from .policies import DETECTORS

    doc = _doc()
    return {"rule_version": doc.get("rule_version"), "events": event_catalog().get("events", []), "signals": doc.get("signals", {}), "detectors": sorted(DETECTORS), "profiles": list(doc.get("profiles", {}).keys())}

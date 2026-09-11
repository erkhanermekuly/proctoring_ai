"""Политики прокторинга (ТЗ §10, §22): версионирование policy-1.0.N, системные шаблоны только для чтения.

Изменение политики создаёт новую запись (старая остаётся с is_active=false) — активные сессии продолжают работать
со снимком policy_snapshot, зафиксированным при старте (ТЗ §22, ADR-007/014).
"""

from __future__ import annotations

import re
from typing import Any

from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..api.deps import CurrentUser
from ..core.audit import write_audit
from ..core.errors import Forbidden, NotFound, ValidationFailed
from ..core.states import ProctoringMode
from ..models.admin import AIProfile, ProctoringPolicy
from ..schemas.policies import PolicyCreate, PolicyUpdate

SECTIONS = ("detectors", "thresholds", "identity", "evidence", "offline", "browser", "privacy", "inference", "sensitivity")
DETECTORS = frozenset({"face_presence", "multiple_faces", "identity_drift", "head_pose", "gaze_proxy", "phone_object", "voice_activity", "multiple_speakers", "scene_quality", "browser_guard", "sensor_guard"})
LIVENESS = frozenset({"none", "passive", "active"})
OFFLINE_POLICIES = frozenset({"continue", "pause", "terminate"})
LOCKDOWN = frozenset({"web", "seb"})
BACKENDS = frozenset({"webgpu", "wasm", "cpu"})
_VERSION_RE = re.compile(r"^policy-(\d+)\.(\d+)\.(\d+)$")
# чувствительность детекторов OpenProctorAI (ProfileView/proctoringSensitivity.ts), хранится в политике и
# замораживается в policy_snapshot на старте сессии (ADR-007, ADR-022); без live-sync каждые 10 с
SENSITIVITY_SLIDERS = ("gaze_sensitivity", "head_movement_sensitivity", "phone_detection_sensitivity", "multiple_person_sensitivity", "audio_sensitivity", "tab_switch_sensitivity")
SENSITIVITY_DEFAULTS: dict[str, Any] = {
    "gaze_sensitivity": 55, "head_movement_sensitivity": 55, "phone_detection_sensitivity": 60, "multiple_person_sensitivity": 65, "audio_sensitivity": 55, "tab_switch_sensitivity": 70,
    "object_confidence": 0.25, "detect_noise": True,
}


def _num(section: str, cfg: dict[str, Any], key: str, lo: float | None = None, hi: float | None = None) -> None:
    v = cfg.get(key)
    if v is None:
        return
    if isinstance(v, bool) or not isinstance(v, int | float):
        raise ValidationFailed(f"{section}.{key}: ожидается число")
    if (lo is not None and v < lo) or (hi is not None and v > hi):
        raise ValidationFailed(f"{section}.{key}: допустимый диапазон {lo}–{hi}")


def _bools(section: str, cfg: dict[str, Any], keys: tuple[str, ...]) -> None:
    for k in keys:
        if k in cfg and not isinstance(cfg[k], bool):
            raise ValidationFailed(f"{section}.{k}: ожидается true/false")


def resolve_sensitivity(cfg: dict[str, Any] | None) -> dict[str, Any]:
    """Секция sensitivity с дефолтами для отсутствующих ключей (старые политики и snapshot без секции)."""
    return {**SENSITIVITY_DEFAULTS, **{k: v for k, v in (cfg or {}).items() if k in SENSITIVITY_DEFAULTS}}


def validate_sensitivity(sens: Any) -> dict[str, Any]:
    if sens is None:
        return dict(SENSITIVITY_DEFAULTS)
    if not isinstance(sens, dict):
        raise ValidationFailed("sensitivity: ожидается словарь")
    bad = set(sens) - set(SENSITIVITY_DEFAULTS)
    if bad:
        raise ValidationFailed(f"sensitivity: неизвестные параметры: {', '.join(sorted(bad))}", details={"allowed": sorted(SENSITIVITY_DEFAULTS)})
    for k in SENSITIVITY_SLIDERS:
        _num("sensitivity", sens, k, 0, 100)
    _num("sensitivity", sens, "object_confidence", 0.10, 0.85)
    _bools("sensitivity", sens, ("detect_noise",))
    return resolve_sensitivity(sens)


def validate_policy(cfg: dict[str, Any]) -> dict[str, Any]:
    """Проверка секций политики. Возвращает нормализованный словарь секций."""
    out: dict[str, Any] = {}
    detectors = cfg.get("detectors")
    if not isinstance(detectors, dict) or not detectors:
        raise ValidationFailed("detectors: требуется непустой словарь {детектор: true/false}")
    bad = set(detectors) - DETECTORS
    if bad:
        raise ValidationFailed(f"detectors: неизвестные детекторы: {', '.join(sorted(bad))}", details={"allowed": sorted(DETECTORS)})
    if any(not isinstance(v, bool) for v in detectors.values()):
        raise ValidationFailed("detectors: значения должны быть true/false")
    out["detectors"] = dict(detectors)
    th = cfg.get("thresholds") or {}
    if not isinstance(th, dict):
        raise ValidationFailed("thresholds: ожидается словарь")
    for k, v in th.items():
        if isinstance(v, bool) or not isinstance(v, int | float) or v < 0:
            raise ValidationFailed(f"thresholds.{k}: ожидается неотрицательное число")
    _num("thresholds", th, "identity_threshold", 0.0, 1.0)
    out["thresholds"] = dict(th)
    ident = cfg.get("identity") or {}
    _bools("identity", ident, ("face_verification", "store_biometric_template"))
    if "liveness" in ident and ident["liveness"] not in LIVENESS:
        raise ValidationFailed("identity.liveness: допустимо none|passive|active")
    _num("identity", ident, "threshold", 0.0, 1.0)
    _num("identity", ident, "periodic_minutes", 0, 24 * 60)
    out["identity"] = dict(ident)
    ev = cfg.get("evidence") or {}
    _num("evidence", ev, "pre_seconds", 5, 10)
    _num("evidence", ev, "post_seconds", 5, 10)
    _num("evidence", ev, "retention_days", 1, 3650)
    _bools("evidence", ev, ("screen_clips", "audio"))
    out["evidence"] = dict(ev)
    off = cfg.get("offline") or {}
    if "policy" in off and off["policy"] not in OFFLINE_POLICIES:
        raise ValidationFailed("offline.policy: допустимо continue|pause|terminate")
    _num("offline", off, "grace_seconds", 0, 3600)
    _num("offline", off, "heartbeat_seconds", 1, 120)
    out["offline"] = dict(off)
    br = cfg.get("browser") or {}
    _bools("browser", br, ("require_fullscreen", "require_screen_share", "block_copy_paste"))
    if "lockdown" in br and br["lockdown"] not in LOCKDOWN:
        raise ValidationFailed("browser.lockdown: допустимо web|seb")
    out["browser"] = dict(br)
    pr = cfg.get("privacy") or {}
    _bools("privacy", pr, ("store_biometric_template", "live_video_allowed", "screen_monitoring"))
    if "notice_version" in pr and (not isinstance(pr["notice_version"], str) or not pr["notice_version"].strip()):
        raise ValidationFailed("privacy.notice_version: ожидается непустая строка")
    out["privacy"] = dict(pr)
    inf = cfg.get("inference") or {}
    _num("inference", inf, "min_fps", 2, 10)
    _num("inference", inf, "max_fps", 2, 10)
    if inf.get("min_fps") is not None and inf.get("max_fps") is not None and inf["min_fps"] > inf["max_fps"]:
        raise ValidationFailed("inference: min_fps не может превышать max_fps")
    if "backend_preference" in inf:
        bp = inf["backend_preference"]
        if not isinstance(bp, list) or not bp or set(bp) - BACKENDS:
            raise ValidationFailed("inference.backend_preference: список из webgpu|wasm|cpu")
    out["inference"] = dict(inf)
    out["sensitivity"] = validate_sensitivity(cfg.get("sensitivity"))
    return out


def next_version(current: str | None) -> str:
    m = _VERSION_RE.match(current or "")
    if not m:
        return "policy-1.0.0" if not current else f"{current}.1"
    major, minor, patch = (int(x) for x in m.groups())
    return f"policy-{major}.{minor}.{patch + 1}"


def _visible(user: CurrentUser):  # noqa: ANN202
    return or_(ProctoringPolicy.organization_id == user.organization_id, ProctoringPolicy.organization_id.is_(None))


async def get_policy(db: AsyncSession, user: CurrentUser, policy_id: str) -> ProctoringPolicy:
    row = (await db.execute(select(ProctoringPolicy).where(ProctoringPolicy.id == policy_id, _visible(user)))).scalar_one_or_none()
    if row is None:
        raise NotFound("Политика не найдена")
    return row


async def list_policies(db: AsyncSession, user: CurrentUser, *, mode: str | None = None, include_inactive: bool = False, is_template: bool | None = None) -> list[ProctoringPolicy]:
    stmt = select(ProctoringPolicy).where(_visible(user))
    if not include_inactive:
        stmt = stmt.where(ProctoringPolicy.is_active.is_(True))
    if mode:
        stmt = stmt.where(ProctoringPolicy.mode == mode)
    if is_template is not None:
        stmt = stmt.where(ProctoringPolicy.is_template.is_(is_template))
    return list((await db.execute(stmt.order_by(ProctoringPolicy.organization_id.is_(None), ProctoringPolicy.name, ProctoringPolicy.created_at.desc()))).scalars().all())


async def _check_profile(db: AsyncSession, user: CurrentUser, ai_profile_id: str | None) -> None:
    if ai_profile_id is None:
        return
    row = (await db.execute(select(AIProfile.id).where(AIProfile.id == ai_profile_id, AIProfile.is_active.is_(True), or_(AIProfile.organization_id == user.organization_id, AIProfile.organization_id.is_(None))))).scalar_one_or_none()
    if row is None:
        raise ValidationFailed("AI-профиль не найден или неактивен")


def _sections(row: ProctoringPolicy) -> dict[str, Any]:
    return {s: getattr(row, s) for s in SECTIONS}


def _audit_view(row: ProctoringPolicy) -> dict[str, Any]:
    return {"name": row.name, "version": row.version, "mode": row.mode, "ai_profile_id": row.ai_profile_id, "is_default": row.is_default, **_sections(row)}


async def create_policy(db: AsyncSession, user: CurrentUser, data: PolicyCreate) -> ProctoringPolicy:
    base: dict[str, Any] = {}
    if data.template_id:
        base = _sections(await get_policy(db, user, data.template_id))
    cfg = {**base, **{s: getattr(data, s) for s in SECTIONS if getattr(data, s) is not None}}
    cfg = validate_policy(cfg)
    await _check_profile(db, user, data.ai_profile_id)
    row = ProctoringPolicy(organization_id=user.organization_id, name=data.name, version="policy-1.0.0", is_template=data.is_template, is_default=False, mode=data.mode.value, ai_profile_id=data.ai_profile_id, created_by=user.id, is_active=True, **cfg)
    db.add(row)
    await db.flush()
    await write_audit(db, action="policy.create", object_type="policy", object_id=row.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, new_values=_audit_view(row), details={"template_id": data.template_id}, ip=user.ip, user_agent=user.user_agent)
    return row


async def update_policy(db: AsyncSession, user: CurrentUser, policy_id: str, data: PolicyUpdate) -> ProctoringPolicy:
    old = await get_policy(db, user, policy_id)
    if old.organization_id is None:
        raise Forbidden("Системный шаблон нельзя изменять; создайте политику на его основе (template_id)", code="system_template")
    if not old.is_active:
        raise ValidationFailed("Изменять можно только актуальную версию политики")
    changes = data.model_dump(exclude_unset=True, exclude={"change_note"})
    if not changes:
        raise ValidationFailed("Нет изменений")
    cfg = validate_policy({**_sections(old), **{k: v for k, v in changes.items() if k in SECTIONS}})
    ai_profile_id = changes.get("ai_profile_id", old.ai_profile_id)
    await _check_profile(db, user, ai_profile_id)
    mode = changes["mode"].value if isinstance(changes.get("mode"), ProctoringMode) else (changes.get("mode") or old.mode)
    new = ProctoringPolicy(organization_id=old.organization_id, name=changes.get("name") or old.name, version=next_version(old.version), is_template=old.is_template, is_default=old.is_default, mode=mode, ai_profile_id=ai_profile_id, created_by=user.id, is_active=True, **cfg)
    old.is_active, old.is_default = False, False
    db.add_all([old, new])
    await db.flush()
    await write_audit(db, action="policy.update", object_type="policy", object_id=new.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values=_audit_view(old), new_values=_audit_view(new), details={"previous_id": old.id, "change_note": data.change_note}, ip=user.ip, user_agent=user.user_agent)
    return new


async def deactivate_policy(db: AsyncSession, user: CurrentUser, policy_id: str) -> ProctoringPolicy:
    row = await get_policy(db, user, policy_id)
    if row.organization_id is None:
        raise Forbidden("Системный шаблон нельзя удалить", code="system_template")
    row.is_active, was_default = False, row.is_default
    row.is_default = False
    db.add(row)
    await write_audit(db, action="policy.deactivate", object_type="policy", object_id=row.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values={"is_active": True, "is_default": was_default}, new_values={"is_active": False, "is_default": False}, ip=user.ip, user_agent=user.user_agent)
    return row


async def set_default(db: AsyncSession, user: CurrentUser, policy_id: str) -> ProctoringPolicy:
    row = await get_policy(db, user, policy_id)
    if row.organization_id is None:
        raise ValidationFailed("Системный шаблон уже является умолчанием для своего режима; выберите политику организации")
    if not row.is_active:
        raise ValidationFailed("Неактивную политику нельзя сделать умолчанием")
    others = (await db.execute(select(ProctoringPolicy).where(ProctoringPolicy.organization_id == user.organization_id, ProctoringPolicy.mode == row.mode, ProctoringPolicy.is_default.is_(True), ProctoringPolicy.id != row.id))).scalars().all()
    for o in others:
        o.is_default = False
        db.add(o)
    row.is_default = True
    db.add(row)
    await write_audit(db, action="policy.set_default", object_type="policy", object_id=row.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values={"previous_default_ids": [o.id for o in others]}, new_values={"mode": row.mode, "version": row.version}, ip=user.ip, user_agent=user.user_agent)
    return row


async def defaults(db: AsyncSession, user: CurrentUser) -> dict[str, ProctoringPolicy]:
    """Умолчание по режиму: политика организации с is_default, иначе системный шаблон. Hybrid — режим по умолчанию (ТЗ §5)."""
    rows = (await db.execute(select(ProctoringPolicy).where(_visible(user), ProctoringPolicy.is_active.is_(True), ProctoringPolicy.is_default.is_(True)))).scalars().all()
    out: dict[str, ProctoringPolicy] = {}
    for r in rows:
        if r.organization_id is not None or r.mode not in out:
            out[r.mode] = r
    for r in (await db.execute(select(ProctoringPolicy).where(ProctoringPolicy.organization_id.is_(None), ProctoringPolicy.is_template.is_(True), ProctoringPolicy.is_active.is_(True)))).scalars().all():
        out.setdefault(r.mode, r)
    return dict(sorted(out.items(), key=lambda kv: [m.value for m in ProctoringMode].index(kv[0]) if kv[0] in ProctoringMode.__members__ else 99))

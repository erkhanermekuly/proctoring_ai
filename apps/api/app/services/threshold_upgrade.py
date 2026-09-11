"""Перевод порога сверки лица на шкалу face-api.js (ADR-022): 0.6 → 0.4.

До ADR-022 `identity.threshold` был калиброванной вероятностью MobileFaceNet (ADR-020), теперь это `1 − расстояние`
дескрипторов face-api.js; эквивалент порога OpenProctorAI (расстояние < 0.6) — 0.4. Старое значение 0.6 на новой
шкале означало бы «расстояние < 0.4» — строже эталона.

Изменение идёт тем же путём, что и правка администратором (ТЗ §22, ADR-007/019): новая версия политики, старая
остаётся для истории, запись в audit log. Дополнительно:
- неархивные экзамены, закреплённые за старой версией, переводятся на новую (иначе новые сессии получили бы 0.6);
- сессии, которые ещё не начались (CREATED / SYSTEM_CHECK / IDENTITY_CHECK / READY), переводятся на новую шкалу
  в snapshot — это смена шкалы, а не политики; начатые и завершённые сессии не трогаются.
Идемпотентно: повторный запуск ничего не меняет. Системные шаблоны обновляет bootstrap.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..core.audit import write_audit
from ..core.states import ExamStatus, SessionStatus
from ..models.admin import ProctoringPolicy
from ..models.exam import Exam, ExamSession
from . import policies as policy_service

LEGACY_THRESHOLD = 0.6
NEW_THRESHOLD = 0.4
CHANGE_NOTE = "ADR-022: порог сверки лица 0.6 → 0.4 (шкала face-api.js: 1 − расстояние; 0.4 ⇔ расстояние < 0.6, как в OpenProctorAI)"
NOT_STARTED = (SessionStatus.CREATED, SessionStatus.SYSTEM_CHECK, SessionStatus.IDENTITY_CHECK, SessionStatus.READY)
_KEYS = (("identity", "threshold"), ("thresholds", "identity_threshold"))


@dataclass
class UpgradeReport:
    policies: list[dict[str, Any]] = field(default_factory=list)
    exams: list[dict[str, Any]] = field(default_factory=list)
    sessions: list[str] = field(default_factory=list)


def _is_legacy(v: Any, legacy: float) -> bool:
    return isinstance(v, int | float) and not isinstance(v, bool) and abs(float(v) - legacy) < 1e-9


def _upgraded(sections: dict[str, Any], legacy: float, new: float) -> tuple[dict[str, Any], bool]:
    """Копия секций с заменой порога (identity.threshold и thresholds.identity_threshold)."""
    out = {k: (dict(v) if isinstance(v, dict) else v) for k, v in sections.items()}
    changed = False
    for section, key in _KEYS:
        cfg = out.get(section)
        if isinstance(cfg, dict) and _is_legacy(cfg.get(key), legacy):
            cfg[key] = new
            changed = True
    return out, changed


async def upgrade_identity_threshold(db: AsyncSession, *, legacy: float = LEGACY_THRESHOLD, new: float = NEW_THRESHOLD, dry_run: bool = False) -> UpgradeReport:
    report = UpgradeReport()
    policies = (await db.execute(select(ProctoringPolicy).where(ProctoringPolicy.organization_id.is_not(None), ProctoringPolicy.is_active.is_(True)))).scalars().all()
    for old in policies:
        sections, changed = _upgraded(policy_service._sections(old), legacy, new)
        if not changed:
            continue
        cfg = policy_service.validate_policy(sections)
        exams = (await db.execute(select(Exam).where(Exam.policy_id == old.id, Exam.status != ExamStatus.ARCHIVED))).scalars().all()
        entry = {"organization_id": old.organization_id, "name": old.name, "old_id": old.id, "old_version": old.version, "new_version": policy_service.next_version(old.version), "exams": len(exams)}
        report.policies.append(entry)
        if dry_run:
            report.exams.extend({"exam_id": e.id, "title": e.title, "policy": old.name} for e in exams)
            continue
        row = ProctoringPolicy(
            organization_id=old.organization_id, name=old.name, version=entry["new_version"], is_template=old.is_template, is_default=old.is_default, mode=old.mode, ai_profile_id=old.ai_profile_id,
            created_by=None, is_active=True, **cfg,
        )
        old.is_active, old.is_default = False, False
        db.add_all([old, row])
        await db.flush()
        entry["new_id"] = row.id
        await write_audit(
            db, action="policy.update", object_type="policy", object_id=row.id, actor_id=None, actor_role="system", organization_id=old.organization_id,
            old_values=policy_service._audit_view(old), new_values=policy_service._audit_view(row), details={"previous_id": old.id, "change_note": CHANGE_NOTE},
        )
        for exam in exams:
            exam.policy_id = row.id
            db.add(exam)
            report.exams.append({"exam_id": exam.id, "title": exam.title, "policy": old.name})
            await write_audit(
                db, action="exam.policy_upgrade", object_type="exam", object_id=exam.id, actor_id=None, actor_role="system", organization_id=exam.organization_id,
                old_values={"policy_id": old.id, "policy_version": old.version}, new_values={"policy_id": row.id, "policy_version": row.version}, details={"change_note": CHANGE_NOTE},
            )

    sessions = (await db.execute(select(ExamSession).where(ExamSession.status.in_(NOT_STARTED)))).scalars().all()
    for s in sessions:
        snap = dict(s.policy_snapshot or {})
        sections, changed = _upgraded({k: snap.get(k) for k, _ in _KEYS}, legacy, new)
        if not changed:
            continue
        report.sessions.append(s.id)
        if dry_run:
            continue
        s.policy_snapshot = {**snap, **{k: v for k, v in sections.items() if v is not None}}
        db.add(s)
        await write_audit(
            db, action="session.snapshot_upgrade", object_type="exam_session", object_id=s.id, actor_id=None, actor_role="system", organization_id=s.organization_id,
            old_values={"identity_threshold": legacy}, new_values={"identity_threshold": new}, details={"change_note": CHANGE_NOTE, "status": s.status.value},
        )
    await db.flush()
    return report

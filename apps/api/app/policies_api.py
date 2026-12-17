"""Версионированные политики прокторинга организации.

Настройки проверяются схемой ``session_rules.PolicySettings`` (422 POLICY_SETTINGS_INVALID с
перечнем полей) и сохраняются нормализованными — со всеми значениями по умолчанию, чтобы
версия политики однозначно описывала поведение (ТЗ §10, §22).
"""

from typing import Any, Literal

from fastapi import APIRouter, Depends, Query, Request, status
from pydantic import BaseModel, ValidationError
from sqlalchemy import func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.accounts import lock_organization
from app.audit import add_audit_log
from app.authz import authorize_exam
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.models import ProctoringPolicy
from app.risk_engine import RULE_VERSION, WEIGHTS
from app.schemas import PolicyCreateRequest, PolicyResponse, RiskDefaultsResponse
from app.session_rules import (
    AI_DETECTORS,
    PROCTORING_MODES,
    PolicySettings,
    parse_exam_rules,
    parse_policy_settings,
    validation_fields,
)

router = APIRouter(tags=["policies"])
POLICY_VERSION_RETRIES = 3


def validated_settings(raw: dict) -> dict:
    try:
        return PolicySettings.model_validate(raw).model_dump()
    except ValidationError as exc:
        raise api_error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "POLICY_SETTINGS_INVALID",
            "Policy settings do not match the schema",
            fields=validation_fields(exc),
        ) from exc


def not_found() -> Exception:
    return api_error(status.HTTP_404_NOT_FOUND, "POLICY_NOT_FOUND", "Policy not found")


@router.get("/policies", response_model=list[PolicyResponse])
async def list_policies(
    principal: Principal = Depends(require_permission("policies.manage")),
    db: AsyncSession = Depends(get_db),
) -> list[ProctoringPolicy]:
    return list(
        await db.scalars(
            select(ProctoringPolicy)
            .where(ProctoringPolicy.organization_id == principal.organization_id)
            .order_by(ProctoringPolicy.name, ProctoringPolicy.version.desc())
        )
    )


@router.get("/policies/risk-defaults", response_model=RiskDefaultsResponse)
async def risk_defaults(
    principal: Principal = Depends(require_permission("policies.manage", "exams.manage")),
) -> RiskDefaultsResponse:
    """Веса сигналов по умолчанию — основа для профиля CUSTOM в форме политики и в правилах
    прокторинга экзамена (поэтому доступны и преподавателю)."""
    del principal
    return RiskDefaultsResponse(rule_version=RULE_VERSION, weights=dict(WEIGHTS))


class EffectivePolicyResponse(BaseModel):
    """Политика, на которой основаны правила экзамена (или организации), только для чтения.

    ``source``: EXAM — версия выбрана в экзамене; ACTIVE — активная политика организации;
    DEFAULT — политики нет, действуют настройки по умолчанию. ``detectors`` — итоговые флаги
    политики (в режиме MANUAL AI-детекторы выключены), как в snapshot сессии. ``exam_rules`` —
    собственные правила экзамена (``exams.proctoring_json``), если он их задаёт: тогда попытка
    получает их, а от политики — только срок хранения записей.
    """

    source: Literal["EXAM", "ACTIVE", "DEFAULT"]
    policy: PolicyResponse | None
    mode: str
    risk_profile: str
    settings: dict[str, Any]
    detectors: dict[str, bool]
    exam_rules: dict[str, Any] | None = None


@router.get("/policies/effective", response_model=EffectivePolicyResponse)
async def effective_policy(
    exam_id: str | None = Query(default=None, max_length=36),
    principal: Principal = Depends(
        require_permission("exams.manage", "exams.oversee", "policies.manage")
    ),
    db: AsyncSession = Depends(get_db),
) -> EffectivePolicyResponse:
    """Чтение действующей политики для экрана правил экзамена (преподавателю недоступен
    список версий ``GET /policies``). С ``exam_id`` — политика этого экзамена (404, если
    экзамен вне области пользователя), без него — активная политика организации."""
    exam = await authorize_exam(db, principal, exam_id) if exam_id else None
    source: Literal["EXAM", "ACTIVE", "DEFAULT"] = "ACTIVE"
    if exam is not None and exam.policy_id:
        source = "EXAM"
        condition = ProctoringPolicy.id == exam.policy_id
    else:
        condition = ProctoringPolicy.is_active.is_(True)
    policy = await db.scalar(
        select(ProctoringPolicy).where(
            ProctoringPolicy.organization_id == principal.organization_id, condition
        )
    )
    if policy is None:
        source = "DEFAULT"
    settings = parse_policy_settings(policy.settings_json if policy else None)
    mode = policy.mode if policy and policy.mode in PROCTORING_MODES else "HYBRID"
    detectors = settings.detectors.model_dump()
    if mode == "MANUAL" or settings.disable_ai:
        detectors.update(dict.fromkeys(AI_DETECTORS, False))
    exam_rules = parse_exam_rules(exam.proctoring_json) if exam is not None else None
    return EffectivePolicyResponse(
        source=source,
        policy=PolicyResponse.model_validate(policy) if policy else None,
        mode=mode,
        risk_profile=policy.risk_profile if policy else "BALANCED",
        settings=settings.model_dump(),
        detectors=detectors,
        exam_rules=exam_rules.model_dump() if exam_rules is not None else None,
    )


@router.get("/policies/{policy_id}", response_model=PolicyResponse)
async def get_policy(
    policy_id: str,
    principal: Principal = Depends(require_permission("policies.manage")),
    db: AsyncSession = Depends(get_db),
) -> ProctoringPolicy:
    policy = await db.scalar(
        select(ProctoringPolicy).where(
            ProctoringPolicy.id == policy_id,
            ProctoringPolicy.organization_id == principal.organization_id,
        )
    )
    if policy is None:
        raise not_found()
    return policy


@router.post("/policies", response_model=PolicyResponse, status_code=status.HTTP_201_CREATED)
async def create_policy(
    payload: PolicyCreateRequest,
    request: Request,
    principal: Principal = Depends(require_permission("policies.manage")),
    db: AsyncSession = Depends(get_db),
) -> ProctoringPolicy:
    settings = validated_settings(payload.settings)
    # После db.rollback() атрибуты ORM-объектов (principal.user) истекают, и обращение к ним
    # в async даёт MissingGreenlet — идентификаторы копируются заранее.
    organization_id, user_id = principal.organization_id, principal.user.id
    name = " ".join(payload.name.split())
    policy: ProctoringPolicy | None = None
    # Версия = max + 1 без блокировки; при параллельном создании уникальный ключ
    # (organization, name, version) сработает — повторяем с новым номером вместо 500.
    for _ in range(POLICY_VERSION_RETRIES):
        last_version = await db.scalar(
            select(func.max(ProctoringPolicy.version)).where(
                ProctoringPolicy.organization_id == organization_id,
                ProctoringPolicy.name == name,
            )
        )
        candidate = ProctoringPolicy(
            organization_id=organization_id,
            name=name,
            version=int(last_version or 0) + 1,
            mode=payload.mode,
            risk_profile=payload.risk_profile,
            settings_json=settings,
            created_by=user_id,
        )
        db.add(candidate)
        try:
            await db.flush()
        except IntegrityError:
            await db.rollback()
            continue
        policy = candidate
        break
    if policy is None:
        raise api_error(
            status.HTTP_409_CONFLICT, "POLICY_VERSION_CONFLICT", "Policy version conflict, retry"
        )
    add_audit_log(
        db,
        request=request,
        action="policy.version_created",
        object_type="proctoring_policy",
        object_id=policy.id,
        organization_id=organization_id,
        actor_id=user_id,
        new_values={
            "name": policy.name,
            "version": policy.version,
            "mode": policy.mode,
            "risk_profile": policy.risk_profile,
            "settings": settings,
        },
    )
    await db.commit()
    await db.refresh(policy)
    return policy


@router.post("/policies/{policy_id}/activate", response_model=PolicyResponse)
async def activate_policy(
    policy_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("policies.manage")),
    db: AsyncSession = Depends(get_db),
) -> ProctoringPolicy:
    """Одна активная политика на организацию.

    Раньше две параллельные активации блокировали каждая «свою» строку, а затем массовым
    UPDATE ждали чужую — дедлок (1213, ответ 500). Теперь единственная точка сериализации —
    строка организации (SELECT … FOR UPDATE), после неё — один UPDATE по индексу.
    """
    organization_id, user_id = principal.organization_id, principal.user.id
    await lock_organization(db, organization_id)
    policy = await db.scalar(
        select(ProctoringPolicy)
        .where(
            ProctoringPolicy.id == policy_id,
            ProctoringPolicy.organization_id == organization_id,
        )
        .execution_options(populate_existing=True)
    )
    if policy is None:
        raise not_found()
    previous = (
        await db.execute(
            select(ProctoringPolicy.id, ProctoringPolicy.name, ProctoringPolicy.version).where(
                ProctoringPolicy.organization_id == organization_id,
                ProctoringPolicy.is_active.is_(True),
            )
        )
    ).first()
    await db.execute(
        update(ProctoringPolicy)
        .where(
            ProctoringPolicy.organization_id == organization_id,
            ProctoringPolicy.is_active.is_(True),
            ProctoringPolicy.id != policy.id,
        )
        .values(is_active=False)
        .execution_options(synchronize_session=False)
    )
    policy.is_active = True
    add_audit_log(
        db,
        request=request,
        action="policy.activated",
        object_type="proctoring_policy",
        object_id=policy.id,
        organization_id=organization_id,
        actor_id=user_id,
        old_values=(
            {"policy_id": previous.id, "name": previous.name, "version": previous.version}
            if previous is not None
            else None
        ),
        new_values={"name": policy.name, "version": policy.version},
    )
    await db.commit()
    await db.refresh(policy)
    return policy


@router.post("/policies/{policy_id}/deactivate", response_model=PolicyResponse)
async def deactivate_policy(
    policy_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("policies.manage")),
    db: AsyncSession = Depends(get_db),
) -> ProctoringPolicy:
    """Снять активную версию: новые сессии получают настройки по умолчанию (или политику,
    указанную в экзамене). Уже созданные сессии сохраняют свой снимок политики."""
    organization_id, user_id = principal.organization_id, principal.user.id
    await lock_organization(db, organization_id)
    policy = await db.scalar(
        select(ProctoringPolicy)
        .where(
            ProctoringPolicy.id == policy_id,
            ProctoringPolicy.organization_id == organization_id,
        )
        .execution_options(populate_existing=True)
    )
    if policy is None:
        raise not_found()
    if policy.is_active:
        policy.is_active = False
        add_audit_log(
            db,
            request=request,
            action="policy.deactivated",
            object_type="proctoring_policy",
            object_id=policy.id,
            organization_id=organization_id,
            actor_id=user_id,
            old_values={"is_active": True},
            new_values={"name": policy.name, "version": policy.version, "is_active": False},
        )
        await db.commit()
        await db.refresh(policy)
    return policy

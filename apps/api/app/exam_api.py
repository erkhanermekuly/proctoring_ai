"""Авторинг экзаменов: создание, изменение черновика, публикация, архив, сотрудники.

Управляет экзаменом владелец, сотрудник с ролью TEACHER или надзорная роль (authz);
сотрудник-проктор видит экзамен только для наблюдения. Назначения студентов —
``exam_assignments_api`` (подключается к этому роутеру). Флаг ``can_manage`` в ответах
учитывает и право ``exams.manage``: комиссия (``exams.oversee`` без него) видит экзамены
только для просмотра, как и сервер, отвечающий ей 403 на изменения.
"""

from fastapi import APIRouter, Depends, Request, status
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import raiseload

from app.audit import add_audit_log
from app.authz import (
    OVERSEE_PERMISSION,
    accessible_exam_filter,
    authorize_bank,
    authorize_exam,
    can_manage_exam,
    managed_exam_ids,
)
from app.db import get_db
from app.dependencies import Principal, current_principal, require_permission
from app.errors import api_error
from app.exam_assignments_api import router as assignments_router
from app.exam_bank_sync import sync_exam_with_bank
from app.exam_service import (
    ensure_policy,
    ensure_questions_available,
    ensure_window,
    exam_detail,
    exam_values,
    load_exam_with_questions,
    not_editable,
    publish_problems,
    set_exam_questions,
    staff_exam_response,
    validated_exam_rules,
)
from app.exam_staff_api import router as staff_router
from app.models import (
    OPEN_SESSION_STATUSES,
    Exam,
    ExamAssignment,
    ExamQuestion,
    ExamSession,
    ExamStatus,
)
from app.organization_settings import read_controls
from app.schemas import (
    ExamCreateRequest,
    ExamResponse,
    ExamSummaryResponse,
)
from app.schemas_exams import (
    ExamUpdateRequest,
    ServerTimeResponse,
    StudentExamDetailResponse,
    StudentExamResponse,
    error_responses,
)
from app.timeutils import as_utc, utc_now

router = APIRouter(tags=["exams"])

MANAGE_PERMISSION = "exams.manage"
STAFF_PERMISSIONS = (
    MANAGE_PERMISSION,
    "exams.grade",
    "proctoring.review",
    "reports.read",
    OVERSEE_PERMISSION,
)


def is_staff(principal: Principal) -> bool:
    return any(permission in principal.permissions for permission in STAFF_PERMISSIONS)


def may_manage_exams(principal: Principal) -> bool:
    """Право изменять экзамены вообще; область (владелец/TEACHER/надзор) проверяет authz."""
    return MANAGE_PERMISSION in principal.permissions


@router.post(
    "/exams",
    response_model=ExamResponse,
    status_code=status.HTTP_201_CREATED,
    responses=error_responses(
        {
            422: [
                "EXAM_INVALID",
                "QUESTIONS_UNAVAILABLE",
                "POLICY_NOT_FOUND",
                "EXAM_PROCTORING_INVALID",
            ]
        }
    ),
)
async def create_exam(
    payload: ExamCreateRequest,
    request: Request,
    principal: Principal = Depends(require_permission("exams.manage")),
    db: AsyncSession = Depends(get_db),
) -> ExamResponse:
    organization_id, actor_id = principal.organization_id, principal.user.id
    ensure_window(payload.starts_at, payload.ends_at)
    await ensure_questions_available(db, principal, payload.question_ids, set())
    await ensure_policy(db, organization_id, payload.policy_id)
    proctoring_rules = validated_exam_rules(payload.proctoring)
    if payload.question_bank_id is not None:
        await authorize_bank(db, principal, payload.question_bank_id)
    requires_screen_share = payload.requires_screen_share
    if requires_screen_share is None:
        controls = await read_controls(db, organization_id)
        requires_screen_share = controls.exam.requiresScreenShare
    exam = Exam(
        organization_id=organization_id,
        title=payload.title.strip(),
        description=payload.description,
        starts_at=as_utc(payload.starts_at),
        ends_at=as_utc(payload.ends_at),
        duration_minutes=payload.duration_minutes,
        max_attempts=payload.max_attempts,
        randomize_questions=payload.randomize_questions,
        randomize_options=payload.randomize_options,
        consent_version=payload.consent_version,
        requires_camera=payload.requires_camera,
        requires_microphone=payload.requires_microphone,
        requires_screen_share=requires_screen_share,
        requires_identity_check=payload.requires_identity_check,
        allowed_materials=payload.allowed_materials,
        results_visibility=payload.results_visibility,
        policy_id=payload.policy_id,
        proctoring_json=proctoring_rules,
        questions_per_attempt=payload.questions_per_attempt,
        question_bank_id=payload.question_bank_id,
        created_by=actor_id,
    )
    db.add(exam)
    await db.flush()
    exam_id = exam.id
    await set_exam_questions(db, exam_id, payload.question_ids)
    await sync_exam_with_bank(db, exam)
    add_audit_log(
        db,
        request=request,
        action="exam.created",
        object_type="exam",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=exam_id,
        new_values={**exam_values(exam), "question_count": len(payload.question_ids)},
    )
    await db.commit()
    return await exam_detail(db, principal, exam_id)


@router.get("/exams", response_model=list[ExamSummaryResponse])
async def list_exams(
    exam_status: ExamStatus | None = None,
    principal: Principal = Depends(require_permission(*STAFF_PERMISSIONS)),
    db: AsyncSession = Depends(get_db),
) -> list[ExamSummaryResponse]:
    statement = (
        select(Exam).options(raiseload(Exam.questions)).where(accessible_exam_filter(principal))
    )
    if exam_status is not None:
        statement = statement.where(Exam.status == exam_status)
    exams = list(await db.scalars(statement.order_by(Exam.starts_at.desc(), Exam.id).limit(500)))
    if not exams:
        return []
    counts = dict(
        (
            await db.execute(
                select(ExamQuestion.exam_id, func.count(ExamQuestion.question_id))
                .where(ExamQuestion.exam_id.in_([exam.id for exam in exams]))
                .group_by(ExamQuestion.exam_id)
            )
        ).all()
    )
    manageable = (
        await managed_exam_ids(db, principal, exams) if may_manage_exams(principal) else set()
    )
    return [
        ExamSummaryResponse.model_validate(exam).model_copy(
            update={
                "question_count": int(counts.get(exam.id, 0)),
                "can_manage": exam.id in manageable,
            }
        )
        for exam in exams
    ]


@router.get(
    "/exams/{exam_id}",
    response_model=ExamResponse | StudentExamDetailResponse,
    responses=error_responses({404: ["EXAM_NOT_FOUND"]}),
)
async def get_exam(
    exam_id: str,
    principal: Principal = Depends(current_principal),
    db: AsyncSession = Depends(get_db),
) -> ExamResponse | StudentExamDetailResponse:
    if is_staff(principal):
        exam = await authorize_exam(db, principal, exam_id, load_questions=True)
        manageable = may_manage_exams(principal) and await can_manage_exam(db, principal, exam)
        return staff_exam_response(exam, manageable)
    exam = await db.scalar(
        select(Exam).options(raiseload(Exam.questions)).where(Exam.id == exam_id)
    )
    if exam is None or exam.organization_id != principal.organization_id:
        raise api_error(404, "EXAM_NOT_FOUND", "Exam not found")
    assignment = await db.scalar(
        select(ExamAssignment.id).where(
            ExamAssignment.exam_id == exam.id,
            ExamAssignment.student_id == principal.user.id,
        )
    )
    if assignment is None or exam.status != ExamStatus.PUBLISHED:
        raise api_error(404, "EXAM_NOT_FOUND", "Exam not found")
    # Содержимое вопросов студент получает только внутри запущенной сессии (связь не
    # загружается: raiseload), поэтому поля экзамена читаются моделью без вопросов.
    summary = StudentExamResponse.model_validate(exam, from_attributes=True)
    return StudentExamDetailResponse(**summary.model_dump(), questions=[])


@router.patch(
    "/exams/{exam_id}",
    response_model=ExamResponse,
    responses=error_responses(
        {
            403: ["EXAM_MANAGE_FORBIDDEN"],
            404: ["EXAM_NOT_FOUND"],
            409: ["EXAM_NOT_EDITABLE"],
            422: [
                "EXAM_INVALID",
                "QUESTIONS_UNAVAILABLE",
                "POLICY_NOT_FOUND",
                "EXAM_PROCTORING_INVALID",
            ],
        }
    ),
)
async def update_exam(
    exam_id: str,
    payload: ExamUpdateRequest,
    request: Request,
    principal: Principal = Depends(require_permission("exams.manage")),
    db: AsyncSession = Depends(get_db),
) -> ExamResponse:
    organization_id, actor_id = principal.organization_id, principal.user.id
    exam = await authorize_exam(db, principal, exam_id, load_questions=True, lock=True, manage=True)
    if exam.status != ExamStatus.DRAFT:
        raise not_editable(exam)
    changes = payload.model_dump(exclude_unset=True)
    question_ids = changes.pop("question_ids", None)
    starts_at = as_utc(changes.get("starts_at", exam.starts_at))
    ends_at = as_utc(changes.get("ends_at", exam.ends_at))
    ensure_window(starts_at, ends_at)
    if "policy_id" in changes:
        await ensure_policy(db, organization_id, changes["policy_id"])
    if "proctoring" in changes:
        changes["proctoring_json"] = validated_exam_rules(changes.pop("proctoring"))
    if changes.get("question_bank_id") is not None:
        await authorize_bank(db, principal, changes["question_bank_id"])
    old = exam_values(exam)
    old_question_ids = [question.id for question in exam.questions]
    if question_ids is not None:
        await ensure_questions_available(db, principal, question_ids, set(old_question_ids))
    for name, value in changes.items():
        if name in {"starts_at", "ends_at"}:
            value = as_utc(value)
        elif name == "title":
            value = value.strip()
        setattr(exam, name, value)
    exam.updated_at = utc_now()
    if question_ids is not None and question_ids != old_question_ids:
        await set_exam_questions(db, exam_id, question_ids)
    await sync_exam_with_bank(db, exam)
    new = exam_values(exam)
    old_values = {key: value for key, value in old.items() if new[key] != value}
    new_values = {key: new[key] for key in old_values}
    if question_ids is not None and question_ids != old_question_ids:
        old_values["question_ids"] = old_question_ids
        new_values["question_ids"] = question_ids
    add_audit_log(
        db,
        request=request,
        action="exam.updated",
        object_type="exam",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=exam_id,
        old_values=old_values,
        new_values=new_values,
    )
    await db.commit()
    return await exam_detail(db, principal, exam_id)


@router.post(
    "/exams/{exam_id}/publish",
    response_model=ExamResponse,
    responses=error_responses(
        {
            403: ["EXAM_MANAGE_FORBIDDEN"],
            404: ["EXAM_NOT_FOUND"],
            409: ["EXAM_NOT_EDITABLE", "EXAM_NOT_READY"],
        }
    ),
)
async def publish_exam(
    exam_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("exams.manage")),
    db: AsyncSession = Depends(get_db),
) -> ExamResponse:
    """DRAFT → PUBLISHED; повтор для опубликованного экзамена — 200 без изменений."""
    organization_id, actor_id = principal.organization_id, principal.user.id
    exam = await authorize_exam(db, principal, exam_id, load_questions=True, lock=True, manage=True)
    if exam.status == ExamStatus.PUBLISHED:
        return staff_exam_response(exam, True)
    if exam.status != ExamStatus.DRAFT:
        raise not_editable(exam)
    if exam.question_bank_id:
        # Экзамен по предмету: перед публикацией — актуальный состав вопросов банка.
        await sync_exam_with_bank(db, exam)
        exam = await load_exam_with_questions(db, exam_id) or exam
    problems = publish_problems(exam, list(exam.questions))
    if problems:
        raise api_error(409, "EXAM_NOT_READY", "Exam cannot be published yet", errors=problems)
    exam.status = ExamStatus.PUBLISHED
    exam.updated_at = utc_now()
    add_audit_log(
        db,
        request=request,
        action="exam.published",
        object_type="exam",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=exam_id,
        old_values={"status": ExamStatus.DRAFT},
        new_values={"status": ExamStatus.PUBLISHED, "question_count": len(exam.questions)},
    )
    await db.commit()
    return await exam_detail(db, principal, exam_id)


@router.post(
    "/exams/{exam_id}/archive",
    response_model=ExamResponse,
    responses=error_responses(
        {403: ["EXAM_MANAGE_FORBIDDEN"], 404: ["EXAM_NOT_FOUND"], 409: ["EXAM_HAS_ACTIVE_SESSIONS"]}
    ),
)
async def archive_exam(
    exam_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("exams.manage")),
    db: AsyncSession = Depends(get_db),
) -> ExamResponse:
    """Экзамен скрывается у студентов; нельзя, пока идут незавершённые попытки."""
    organization_id, actor_id = principal.organization_id, principal.user.id
    exam = await authorize_exam(db, principal, exam_id, lock=True, manage=True)
    if exam.status != ExamStatus.ARCHIVED:
        open_sessions = await db.scalar(
            select(func.count(ExamSession.id)).where(
                ExamSession.exam_id == exam_id, ExamSession.status.in_(OPEN_SESSION_STATUSES)
            )
        )
        if open_sessions:
            raise api_error(
                409,
                "EXAM_HAS_ACTIVE_SESSIONS",
                "The exam has unfinished attempts",
                count=int(open_sessions),
            )
        old_status = exam.status
        exam.status = ExamStatus.ARCHIVED
        exam.updated_at = utc_now()
        add_audit_log(
            db,
            request=request,
            action="exam.archived",
            object_type="exam",
            organization_id=organization_id,
            actor_id=actor_id,
            object_id=exam_id,
            old_values={"status": old_status},
            new_values={"status": ExamStatus.ARCHIVED},
        )
        await db.commit()
    return await exam_detail(db, principal, exam_id)


@router.get(
    "/exams/{exam_id}/server-time",
    response_model=ServerTimeResponse,
    responses=error_responses({404: ["EXAM_NOT_FOUND"]}),
)
async def exam_server_time(
    exam_id: str,
    principal: Principal = Depends(current_principal),
    db: AsyncSession = Depends(get_db),
) -> ServerTimeResponse:
    """Серверное время (UTC, суффикс Z) для синхронизации таймера до старта сессии."""
    exam = await db.scalar(
        select(Exam.id).where(Exam.id == exam_id, Exam.organization_id == principal.organization_id)
    )
    if exam is None:
        raise api_error(404, "EXAM_NOT_FOUND", "Exam not found")
    return ServerTimeResponse(server_time=utc_now())


router.include_router(assignments_router)
router.include_router(staff_router)

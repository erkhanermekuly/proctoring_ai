"""ИИ-генерация вопросов банка по теме (задания выполняет app.question_generation)."""

from fastapi import APIRouter, Depends, Request, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.authz import authorize_bank
from app.config import get_settings
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.models import Question, QuestionGenerationJob, QuestionGenerationStatus
from app.organization_settings import read_controls
from app.question_generation import is_enabled
from app.schemas_exams import (
    GeneratedQuestionRef,
    QuestionGenerationJobResponse,
    QuestionGenerationRequest,
    QuestionGenerationStateResponse,
    error_responses,
)

router = APIRouter(tags=["questions"])

RECENT_JOBS = 5
ACTIVE_STATUSES = (QuestionGenerationStatus.PENDING, QuestionGenerationStatus.RUNNING)


async def recent_jobs(db: AsyncSession, bank_id: str) -> list[QuestionGenerationJobResponse]:
    jobs = list(
        await db.scalars(
            select(QuestionGenerationJob)
            .where(QuestionGenerationJob.bank_id == bank_id)
            .order_by(QuestionGenerationJob.created_at.desc())
            .limit(RECENT_JOBS)
        )
    )
    # Созданные заданиями вопросы (активные), чтобы экзамен добавил их к себе из мастера.
    ids = [question_id for job in jobs for question_id in (job.question_ids_json or [])]
    found: dict[str, Question] = {}
    if ids:
        rows = await db.scalars(
            select(Question).where(Question.id.in_(ids), Question.is_active.is_(True))
        )
        found = {row.id: row for row in rows}
    result = []
    for job in jobs:
        refs = [
            GeneratedQuestionRef(
                id=row.id,
                prompt=row.prompt,
                question_type=str(row.question_type),
                points=float(row.points),
            )
            for question_id in job.question_ids_json or []
            if (row := found.get(question_id)) is not None
        ]
        result.append(
            QuestionGenerationJobResponse.model_validate(job).model_copy(update={"questions": refs})
        )
    return result


@router.get(
    "/question-banks/{bank_id}/generation",
    response_model=QuestionGenerationStateResponse,
    responses=error_responses({404: ["QUESTION_BANK_NOT_FOUND"]}),
)
async def generation_state(
    bank_id: str,
    principal: Principal = Depends(require_permission("questions.manage")),
    db: AsyncSession = Depends(get_db),
) -> QuestionGenerationStateResponse:
    await authorize_bank(db, principal, bank_id)
    settings = get_settings()
    controls = await read_controls(db, principal.organization_id)
    return QuestionGenerationStateResponse(
        enabled=controls.generation and is_enabled(settings),
        max_per_job=min(settings.ai_questions_max_per_job, controls.limit),
        jobs=await recent_jobs(db, bank_id),
    )


@router.post(
    "/question-banks/{bank_id}/generation",
    response_model=QuestionGenerationJobResponse,
    status_code=status.HTTP_202_ACCEPTED,
    responses=error_responses(
        {
            404: ["QUESTION_BANK_NOT_FOUND"],
            409: ["GENERATION_IN_PROGRESS"],
            422: ["GENERATION_TOO_LARGE"],
            503: ["AI_GENERATION_DISABLED"],
        }
    ),
)
async def start_generation(
    bank_id: str,
    payload: QuestionGenerationRequest,
    request: Request,
    principal: Principal = Depends(require_permission("questions.manage")),
    db: AsyncSession = Depends(get_db),
) -> QuestionGenerationJobResponse:
    """Ставит задание в очередь (202); вопросы появляются в банке по мере генерации."""
    organization_id, actor_id = principal.organization_id, principal.user.id
    bank = await authorize_bank(db, principal, bank_id, lock=True)
    settings = get_settings()
    controls = await read_controls(db, organization_id)
    if not controls.generation or not is_enabled(settings):
        raise api_error(503, "AI_GENERATION_DISABLED", "AI question generation is not configured")
    if payload.count > min(settings.ai_questions_max_per_job, controls.limit):
        raise api_error(
            422,
            "GENERATION_TOO_LARGE",
            "Too many questions for one generation",
            max_per_job=min(settings.ai_questions_max_per_job, controls.limit),
        )
    running = await db.scalar(
        select(QuestionGenerationJob.id).where(
            QuestionGenerationJob.bank_id == bank.id,
            QuestionGenerationJob.status.in_(ACTIVE_STATUSES),
        )
    )
    if running is not None:
        raise api_error(
            409, "GENERATION_IN_PROGRESS", "A generation for this bank is already running"
        )
    job = QuestionGenerationJob(
        organization_id=organization_id,
        bank_id=bank.id,
        topic=payload.topic.strip(),
        language=payload.language,
        requested=payload.count,
        created_count=0,
        status=QuestionGenerationStatus.PENDING,
        created_by=actor_id,
    )
    db.add(job)
    await db.flush()
    add_audit_log(
        db,
        request=request,
        action="question_bank.generation_requested",
        object_type="question_bank",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=bank.id,
        new_values={"job_id": job.id, "count": payload.count, "language": payload.language},
    )
    await db.commit()
    await db.refresh(job)
    return QuestionGenerationJobResponse.model_validate(job)

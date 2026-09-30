"""Статистика экзамена и качества вопросов (ТЗ §8) по завершённым попыткам."""

from decimal import Decimal

from sqlalchemy import case, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.grading import question_points
from app.models import (
    OPEN_SESSION_STATUSES,
    Exam,
    ExamAssignment,
    ExamQuestion,
    ExamSession,
    GradingStatus,
    Question,
    SessionStatus,
    StudentAnswer,
)
from app.schemas_results import ExamStatsResponse, ExamStatsTotals, QuestionStatRow
from app.timeutils import utc_now

FINISHED = (SessionStatus.COMPLETED, SessionStatus.TERMINATED)
PROMPT_PREVIEW = 300


def ratio(numerator: float, denominator: float) -> float | None:
    return round(numerator / denominator, 4) if denominator else None


async def exam_stats(db: AsyncSession, exam: Exam) -> ExamStatsResponse:
    sessions = list(await db.scalars(select(ExamSession).where(ExamSession.exam_id == exam.id)))
    finished = [session for session in sessions if session.status in FINISHED]
    fractions = [
        float(Decimal(str(session.score_earned)) / Decimal(str(session.score_possible)))
        for session in finished
        if session.score_earned is not None and session.score_possible
    ]
    assigned = await db.scalar(
        select(func.count(ExamAssignment.id)).where(ExamAssignment.exam_id == exam.id)
    )
    totals = ExamStatsTotals(
        assigned=int(assigned or 0),
        sessions=len(sessions),
        finished=len(finished),
        in_progress=sum(1 for session in sessions if session.status in OPEN_SESSION_STATUSES),
        graded=sum(1 for session in finished if session.grading_status == GradingStatus.GRADED),
        pending_manual=sum(
            1 for session in finished if session.grading_status == GradingStatus.PENDING_MANUAL
        ),
        average_score_fraction=round(sum(fractions) / len(fractions), 4) if fractions else None,
        min_score_fraction=round(min(fractions), 4) if fractions else None,
        max_score_fraction=round(max(fractions), 4) if fractions else None,
    )
    question_rows = (
        await db.execute(
            select(Question, ExamQuestion)
            .join(ExamQuestion, ExamQuestion.question_id == Question.id)
            .where(ExamQuestion.exam_id == exam.id)
            .order_by(ExamQuestion.position)
        )
    ).all()
    finished_ids = [session.id for session in finished]
    aggregates: dict[str, tuple[int, int, int, float, int]] = {}
    if finished_ids:
        for question_id, answered, graded, correct, points, pending in (
            await db.execute(
                select(
                    StudentAnswer.question_id,
                    func.count(),
                    func.count(StudentAnswer.awarded_points),
                    func.sum(case((StudentAnswer.is_correct.is_(True), 1), else_=0)),
                    func.coalesce(func.sum(StudentAnswer.awarded_points), 0),
                    func.sum(case((StudentAnswer.requires_manual_grading.is_(True), 1), else_=0)),
                )
                .where(StudentAnswer.session_id.in_(finished_ids))
                .group_by(StudentAnswer.question_id)
            )
        ).all():
            aggregates[question_id] = (
                int(answered),
                int(graded),
                int(correct or 0),
                float(points or 0),
                int(pending or 0),
            )
    presented: dict[str, int] = {}
    for session in finished:
        selected = session.selected_question_ids
        chosen = (
            {str(item) for item in selected}
            if isinstance(selected, list) and selected
            else {question.id for question, _ in question_rows}
        )
        for question_id in chosen:
            presented[question_id] = presented.get(question_id, 0) + 1
    questions: list[QuestionStatRow] = []
    for number, (question, exam_question) in enumerate(question_rows, start=1):
        answered, graded, correct, points, pending = aggregates.get(question.id, (0, 0, 0, 0, 0))
        max_points = float(question_points(exam_question, question))
        questions.append(
            QuestionStatRow(
                question_id=question.id,
                number=number,
                question_type=question.question_type,
                prompt=question.prompt[:PROMPT_PREVIEW],
                max_points=max_points,
                presented=presented.get(question.id, 0),
                answered=answered,
                graded=graded,
                correct=correct,
                correct_rate=ratio(correct, graded),
                average_points_fraction=ratio(points, graded * max_points),
                pending_manual=pending,
            )
        )
    return ExamStatsResponse(
        exam_id=exam.id,
        exam_title=exam.title,
        generated_at=utc_now(),
        totals=totals,
        questions=questions,
    )

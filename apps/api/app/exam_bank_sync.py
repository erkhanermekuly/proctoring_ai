"""Экзамен «по предмету»: вопросы экзамена = активные вопросы банка (``exams.question_bank_id``).

Связь живая: новый, импортированный, сгенерированный ИИ или восстановленный вопрос банка сразу
добавляется во все неархивные экзамены этого банка, удалённый — убирается из черновиков
(в опубликованных остаётся ради истории попыток, но в выборку новых попыток не попадает).
Строки ``exam_questions`` создаются как обычно, поэтому доставка, проверка, оценивание и отчёты
работают без изменений. Синхронизация — в момент изменения банка, а не на старте попытки:
одновременный старт сотен студентов не пишет в ``exam_questions``.
"""

from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Exam, ExamQuestion, ExamSection, ExamStatus, Question

SYNCED_STATUSES = (ExamStatus.DRAFT, ExamStatus.PUBLISHED)


async def active_bank_question_ids(db: AsyncSession, bank_id: str) -> list[str]:
    return list(
        await db.scalars(
            select(Question.id)
            .where(Question.bank_id == bank_id, Question.is_active.is_(True))
            .order_by(Question.created_at, Question.id)
        )
    )


async def _main_section_id(db: AsyncSession, exam_id: str) -> str:
    section = await db.scalar(
        select(ExamSection).where(ExamSection.exam_id == exam_id).order_by(ExamSection.position)
    )
    if section is None:
        section = ExamSection(exam_id=exam_id, title="Main", position=0)
        db.add(section)
        await db.flush()
    return section.id


async def sync_exam_with_bank(db: AsyncSession, exam: Exam) -> int:
    """Добавляет в экзамен недостающие активные вопросы его банка; у черновика убирает удалённые.

    Возвращает число добавленных вопросов. Экзамен без банка не меняется.
    """
    if not exam.question_bank_id or exam.status not in SYNCED_STATUSES:
        return 0
    bank_ids = await active_bank_question_ids(db, exam.question_bank_id)
    linked = dict(
        (
            await db.execute(
                select(ExamQuestion.question_id, Question.is_active)
                .join(Question, Question.id == ExamQuestion.question_id)
                .where(ExamQuestion.exam_id == exam.id)
            )
        ).all()
    )
    if exam.status == ExamStatus.DRAFT:
        stale = [
            question_id
            for question_id, active in linked.items()
            if not active and question_id not in bank_ids
        ]
        if stale:
            await db.execute(
                delete(ExamQuestion).where(
                    ExamQuestion.exam_id == exam.id, ExamQuestion.question_id.in_(stale)
                )
            )
    missing = [question_id for question_id in bank_ids if question_id not in linked]
    if not missing:
        await db.flush()
        return 0
    section_id = await _main_section_id(db, exam.id)
    last = await db.scalar(
        select(func.max(ExamQuestion.position)).where(ExamQuestion.exam_id == exam.id)
    )
    start = -1 if last is None else int(last)
    for offset, question_id in enumerate(missing, start=1):
        db.add(
            ExamQuestion(
                exam_id=exam.id,
                question_id=question_id,
                section_id=section_id,
                position=start + offset,
            )
        )
    await db.flush()
    return len(missing)


async def sync_bank_exams(db: AsyncSession, bank_id: str) -> int:
    """После изменения банка: обновить все неархивные экзамены, привязанные к нему."""
    exams = list(
        await db.scalars(
            select(Exam).where(Exam.question_bank_id == bank_id, Exam.status.in_(SYNCED_STATUSES))
        )
    )
    added = 0
    for exam in exams:
        added += await sync_exam_with_bank(db, exam)
    return added


async def attempt_question_pool(db: AsyncSession, exam: Exam) -> list[str]:
    """Вопросы, из которых выбирается попытка: все вопросы экзамена в авторском порядке;
    у экзамена по предмету — только активные (удалённые из банка в новые попытки не идут)."""
    statement = (
        select(ExamQuestion.question_id)
        .where(ExamQuestion.exam_id == exam.id)
        .order_by(ExamQuestion.position, ExamQuestion.question_id)
    )
    if exam.question_bank_id:
        statement = statement.join(Question, Question.id == ExamQuestion.question_id).where(
            Question.is_active.is_(True)
        )
    return list(await db.scalars(statement))

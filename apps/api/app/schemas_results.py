"""Схемы проверки работ, результатов студента и статистики экзамена (F2a)."""

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel

from app.schemas import AnswerOptionResponse
from app.schemas_exams import QuestionAttachmentInfo

# --- Проверка ---------------------------------------------------------------------------------


class GradingQueueItem(BaseModel):
    session_id: str
    exam_id: str
    exam_title: str
    student_id: str
    student_name: str
    attempt_number: int
    status: str
    submitted_at: datetime | None
    grading_status: str | None
    pending_count: int
    score_earned: float | None
    score_possible: float | None


class AnswerFileInfo(BaseModel):
    id: str
    filename: str
    media_type: str
    size_bytes: int
    sha256: str
    url: str | None
    expires_at: datetime | None


class GradingItem(BaseModel):
    question_id: str
    # Номер вопроса в попытке (порядок экзамена, с учётом случайной выборки), с 1.
    number: int
    question_type: str
    prompt: str
    content_json: dict[str, Any] | None
    options: list[AnswerOptionResponse]
    correct_answer: Any | None
    max_points: float
    # Тип вопроса оценивается вручную (эссе, краткий ответ, файл).
    manual: bool
    answered: bool
    value: Any | None
    version: int | None
    answered_at: datetime | None
    is_correct: bool | None
    awarded_points: float | None
    requires_manual_grading: bool
    graded_at: datetime | None
    graded_by: str | None
    grader_comment: str | None
    # Автоматическая оценка изменена проверяющим вручную.
    overridden: bool
    file: AnswerFileInfo | None
    attachments: list[QuestionAttachmentInfo]


class GradingSessionInfo(BaseModel):
    id: str
    exam_id: str
    exam_title: str
    student_id: str
    student_name: str
    student_email: str
    attempt_number: int
    status: str
    started_at: datetime | None
    submitted_at: datetime | None
    grading_status: str | None
    score_earned: float | None
    score_possible: float | None


class SessionGradingResponse(BaseModel):
    session: GradingSessionInfo
    items: list[GradingItem]


# --- Результаты студента ---------------------------------------------------------------------

VisibilityState = Literal["NOT_FINISHED", "HIDDEN", "AWAITING_GRADING", "PRELIMINARY", "FINAL"]


class MyResultResponse(BaseModel):
    session_id: str
    exam_id: str
    exam_title: str
    attempt_number: int
    status: str
    started_at: datetime | None
    submitted_at: datetime | None
    grading_status: str | None
    results_visibility: str
    # Балл показывается только по правилам видимости экзамена (фильтр на сервере).
    score_visible: bool
    visibility_state: VisibilityState
    score_earned: float | None
    score_possible: float | None
    # Эпизоды попытки ещё проверяет проктор; на показ балла не влияет (app.score_release).
    awaiting_proctor_review: bool = False


class StudentReviewItem(BaseModel):
    """Вопрос попытки для самого студента: его ответ, верно ли, баллы и правильный ответ.

    Отдаётся по тем же правилам видимости, что и балл; полей проверяющего (комментарий, кто
    оценил) здесь нет.
    """

    question_id: str
    number: int
    question_type: str
    prompt: str
    content_json: dict[str, Any] | None
    options: list[AnswerOptionResponse]
    # У типов с ручной проверкой правильного ответа нет (None).
    correct_answer: Any | None
    max_points: float
    manual: bool
    answered: bool
    value: Any | None
    is_correct: bool | None
    awarded_points: float | None
    requires_manual_grading: bool
    file: AnswerFileInfo | None
    attachments: list[QuestionAttachmentInfo]


class StudentReviewResponse(BaseModel):
    result: MyResultResponse
    # False — экзамен ещё идёт хотя бы у одного студента: правильные ответы, отметки
    # «верно/неверно» и баллы по вопросам скрыты (null), общий балл — в result.
    answers_visible: bool
    # Раньше этого времени ответы не откроются; null — срок прошёл, но кто-то ещё сдаёт.
    answers_visible_after: datetime | None = None
    items: list[StudentReviewItem]


# --- Статистика ------------------------------------------------------------------------------


class QuestionStatRow(BaseModel):
    question_id: str
    number: int
    question_type: str
    prompt: str
    max_points: float
    # Сколько завершённых попыток получили вопрос (с учётом случайной выборки).
    presented: int
    answered: int
    graded: int
    correct: int
    correct_rate: float | None
    average_points_fraction: float | None
    pending_manual: int


class ExamStatsTotals(BaseModel):
    assigned: int
    sessions: int
    finished: int
    in_progress: int
    graded: int
    pending_manual: int
    average_score_fraction: float | None
    min_score_fraction: float | None
    max_score_fraction: float | None


class ExamStatsResponse(BaseModel):
    exam_id: str
    exam_title: str
    generated_at: datetime
    totals: ExamStatsTotals
    questions: list[QuestionStatRow]


# --- Журнал преподавателя (группа × экзамены) -------------------------------------------------

GradebookCellState = Literal[
    "NOT_ASSIGNED", "NOT_STARTED", "IN_PROGRESS", "COMPLETED", "TERMINATED"
]


class GradebookGroupItem(BaseModel):
    id: str
    name: str
    code: str | None
    member_count: int
    # Экзаменов-столбцов (опубликованных и архивных, которыми пользователь управляет).
    exam_count: int
    # UNGROUPED — раздел «Без группы» (id = "ungrouped"): студенты, назначенные на экзамены
    # пользователя поимённо и не входящие ни в одну видимую ему группу.
    kind: Literal["GROUP", "UNGROUPED"] = "GROUP"


class GradebookGroupList(BaseModel):
    items: list[GradebookGroupItem]


class GradebookExam(BaseModel):
    id: str
    title: str
    status: str
    starts_at: datetime
    ends_at: datetime
    max_attempts: int
    # Студентов группы с назначением и с завершённой попыткой.
    assigned: int
    finished: int
    average_fraction: float | None


class GradebookCell(BaseModel):
    exam_id: str
    state: GradebookCellState
    attempts: int
    # Показанная попытка: лучшая завершённая, иначе идущая.
    session_id: str | None
    attempt_number: int | None
    score_earned: float | None
    score_possible: float | None
    fraction: float | None
    grading_status: str | None
    submitted_at: datetime | None
    risk_score: float | None


class GradebookStudent(BaseModel):
    id: str
    full_name: str
    email: str
    cells: list[GradebookCell]
    finished: int
    average_fraction: float | None


class GradebookResponse(BaseModel):
    group: GradebookGroupItem
    generated_at: datetime
    exams: list[GradebookExam]
    students: list[GradebookStudent]

"""Схемы сдачи экзамена студентом (F2b): назначения, вопросы попытки, файлы ответов.

Модуль не импортирует ``app.schemas``: наоборот, ``app.schemas`` берёт отсюда классы для
``SessionDetailResponse`` и ``AssignmentSummaryResponse`` (без циклического импорта).
Студенческие схемы намеренно не содержат автора экзамена, банков, тегов, авторских позиций
вариантов и правильных ответов (docs/api/contracts.md, «Сдача экзамена (F2b)»).
"""

from datetime import datetime
from typing import Any

from pydantic import BaseModel, Field


class DetectorFlagsResponse(BaseModel):
    face: bool
    objects: bool
    audio: bool
    head_pose: bool
    browser: bool


class ProctoringBlockResponse(BaseModel):
    """Итоговые настройки клиентского прокторинга попытки (из снимка политики)."""

    mode: str
    # Замороженная политика обработки попытки: клиент выбирает по ней канал событий.
    processing_profile: str
    policy_version: str | None = None
    config_hash: str | None = None
    monitoring: dict | None = None
    detectors: DetectorFlagsResponse
    require_fullscreen: bool
    allow_copy_paste: bool
    # Поведение при долгом офлайне (ТЗ §23): CONTINUE | PAUSE | TERMINATE.
    offline_action: str = "CONTINUE"
    # TERMINATE: через сколько минут без связи попытка завершается
    # (policy_snapshot.offline_terminate_minutes, блок собирает session_rules.proctoring_block);
    # для CONTINUE/PAUSE и пока значение не передано — null. Правило видно на шаге «Всё готово».
    offline_terminate_minutes: int | None = None
    # Сроки хранения для политики обработки данных на шаге согласия (ТЗ §7, §22): фрагменты
    # evidence — по снимку политики попытки, снимок проверки личности — по настройке сервера.
    evidence_retention_days: int | None = None
    identity_retention_days: int | None = None
    # Полная запись попытки фрагментами (POST /sessions/{id}/recording) и её битрейт видео.
    full_recording: bool = False
    recording_video_bps: int | None = None


class DeliveryLimitsResponse(BaseModel):
    """Пределы размеров, которые сервер проверяет в этой попытке, в байтах: клиент проверяет
    их заранее и показывает студенту (ответ в JSON, файл ответа, снимок личности)."""

    answer_value_max_bytes: int
    answer_file_max_bytes: int
    identity_check_max_bytes: int


class DeliveryOptionResponse(BaseModel):
    id: str
    text: str
    # Номер в порядке показа этой попытки, а не авторская позиция (она раскрывала бы
    # правильный порядок ORDERING).
    position: int


class MatchingTargetResponse(BaseModel):
    """Цель MATCHING: ``index`` — индекс в авторском ``content.targets``, он же значение в
    ``value`` студента; порядок показа перемешан сервером."""

    index: int
    text: str


class QuestionAttachmentResponse(BaseModel):
    id: str
    filename: str
    media_type: str
    url: str
    expires_at: datetime


class DeliveryQuestionResponse(BaseModel):
    id: str
    question_type: str
    prompt: str
    # Студенту передаются только презентационные ключи content (см. delivery_view).
    content_json: dict[str, Any] | None
    points: float
    options: list[DeliveryOptionResponse]
    targets: list[MatchingTargetResponse] = Field(default_factory=list)
    attachments: list[QuestionAttachmentResponse] = Field(default_factory=list)


class StudentExamResponse(BaseModel):
    """Экзамен глазами студента: без автора, вопросов и правильных ответов."""

    id: str
    title: str
    description: str | None
    status: str
    starts_at: datetime
    ends_at: datetime
    duration_minutes: int
    max_attempts: int
    consent_version: str
    requires_camera: bool
    requires_microphone: bool
    requires_screen_share: bool
    requires_identity_check: bool
    allowed_materials: str | None = None
    results_visibility: str = "IMMEDIATE"


class DeliveryExamResponse(StudentExamResponse):
    randomize_questions: bool
    randomize_options: bool
    # Число вопросов этой попытки (с учётом случайной выборки); вопросы — только в
    # IN_PROGRESS/TEMP_OFFLINE, число известно и до старта.
    question_count: int
    questions: list[DeliveryQuestionResponse]
    # Пределы размеров известны на любом шаге (снимок личности отправляется до старта).
    limits: DeliveryLimitsResponse


class LastSessionSummary(BaseModel):
    """Последняя завершённая попытка назначения; баллы — по правилам видимости."""

    id: str
    attempt_number: int
    status: str
    submitted_at: datetime | None
    score_earned: float | None
    score_possible: float | None
    grading_status: str | None
    awaiting_proctor_review: bool = False


class AnswerFileResponse(BaseModel):
    """Загруженный файл ответа IMAGE_FILE; объект целиком — ``value`` ответа."""

    file_id: str
    name: str
    size: int
    type: str
    sha256: str
